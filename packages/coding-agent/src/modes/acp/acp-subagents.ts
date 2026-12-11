import type { AssistantMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import { getBlobsDir, logger } from "@oh-my-pi/pi-utils";
import type { ContentBlock, SessionConfigOption, SessionNotification, SubagentWorkState } from "@oh-my-pi/pi-utils/acp";
import { AgentRegistry } from "../../registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import { BlobStore, resolveImageDataSync } from "../../session/blob-store";
import { isSilentAbort } from "../../session/messages";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "../../task";
import type { EventBus } from "../../utils/event-bus";
import {
	type AcpLiveMessageState,
	clearLiveAssistantMessageAfterEvent,
	extractAssistantMessageText,
	getLiveMessageId,
	getLiveMessageProgress,
	mapAgentSessionEventToAcpSessionUpdates,
	mapIncomingAgentMessage,
	prepareLiveAssistantMessage,
} from "./acp-event-mapper";

interface ChildStream extends AcpLiveMessageState {
	/** Task-executor / AgentRegistry agent id. */
	agentId: string;
	/** ACP session id the child's own traffic is addressed to. */
	sessionId: string;
	/** ACP session id of the immediate parent, which carries this child's `subagent_update`s. */
	parentSessionId: string;
	title: string;
	description: string | undefined;
	/** Latest work-state snapshot, re-sent when the parent session is loaded/resumed again. */
	state: SubagentWorkState;
	toolArgsById: Map<string, unknown>;
	/** Runs started in this child; numbers each run's delegated prompt. */
	runs: number;
	/**
	 * Runs started but not yet terminal. A wake turn can start before the
	 * previous run emits its terminal frame, so idle is reported only when
	 * the last active run ends.
	 */
	activeRuns: number;
	/** Until the run's first assistant message, an agent-attributed user message is the parent's delegation. */
	awaitingAssignment: boolean;
	/** Whether the current turn streamed an assistant error to the client. */
	turnErrorEmitted: boolean;
	/** Whether initial model/thinking config metadata has been published for this child. */
	configPublished: boolean;
	/**
	 * Timestamps of assistant messages whose turn ended before their own
	 * `message_end` was mapped. Their events can still arrive later, even after
	 * further turns or runs; they are dropped until that `message_end` drains
	 * the entry.
	 */
	settledMessageTimestamps: Set<number>;
	/** The child session's own cwd (its worktree for isolated runs), read from its registry ref. */
	cwd: string | undefined;
}

const IDLE_STATE_BY_LIFECYCLE: Record<Exclude<SubagentLifecyclePayload["status"], "started">, SubagentWorkState> = {
	completed: { state: "idle", stopReason: "end_turn" },
	failed: { state: "idle", stopReason: "error" },
	aborted: { state: "idle", stopReason: "cancelled" },
};

export interface AcpSubagentStreamsOptions {
	protocolSessionId: string;
	session: AgentSession;
	subagentEventBus: EventBus;
	protocolVersion: 1 | 2;
	sendNotification: (notification: SessionNotification) => Promise<void>;
}

/**
 * Exposes the subagents of one ACP session as ACP child sessions
 * (`subagent_update` + `session_message` + child transcript streams).
 *
 * Notifications are held back until {@link start} is called so a client never
 * receives updates for a session id before its setup response arrives.
 */
export class AcpSubagentStreams {
	readonly #protocolSessionId: string;
	readonly #session: AgentSession;
	readonly #protocolVersion: 1 | 2;
	readonly #sendNotification: (notification: SessionNotification) => Promise<void>;
	readonly #children = new Map<string, ChildStream>();
	readonly #agentIdByChildSessionId = new Map<string, string>();
	readonly #blobs = new BlobStore(getBlobsDir());
	readonly #unsubscribers: Array<() => void>;
	/** Held-back notifications until {@link start}; `undefined` once streaming. */
	#pending: SessionNotification[] | undefined = [];

	constructor(options: AcpSubagentStreamsOptions) {
		this.#protocolSessionId = options.protocolSessionId;
		this.#session = options.session;
		this.#protocolVersion = options.protocolVersion;
		this.#sendNotification = options.sendNotification;
		this.#unsubscribers = [
			options.subagentEventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				this.#handleLifecycle(data as SubagentLifecyclePayload);
			}),
			options.subagentEventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				this.#handleEvent(data as SubagentEventPayload);
			}),
		];
	}

	/** ACP session id of an omp agent in this session's tree, or `undefined` when it is not exposed. */
	resolveAgentSessionId(agentId: string): string | undefined {
		if (this.#pending && agentId !== this.#session.getAgentId()) return undefined;
		return this.#routing.resolveAgentSessionId(agentId);
	}

	/** Resolve an ACP child `sessionId` (or bare tracked `agentId`) back to its omp `agentId`. */
	resolveChildAgentId(sessionId: string): string | undefined {
		return this.#agentIdByChildSessionId.get(sessionId) ?? (this.#children.has(sessionId) ? sessionId : undefined);
	}

	readonly #routing = {
		resolveAgentSessionId: (agentId: string): string | undefined =>
			agentId === this.#session.getAgentId() ? this.#protocolSessionId : this.#children.get(agentId)?.sessionId,
	};

	/**
	 * Report an agent message that reached the root outside an ACP prompt turn
	 * (e.g. a detached child writing to the root), in order with child traffic.
	 */
	reportRootIncoming(message: { customType?: unknown; details?: unknown }): void {
		for (const notification of mapIncomingAgentMessage(message, this.#protocolSessionId, this.#routing)) {
			this.#deliver(notification);
		}
	}

	/** Release `unsubscribe` with this stream. */
	track(unsubscribe: () => void): void {
		this.#unsubscribers.push(unsubscribe);
	}

	/**
	 * Begin streaming once the client knows the root session id, sending any
	 * notifications held back until then in their original order.
	 */
	start(): void {
		const pending = this.#pending;
		if (!pending) return;
		this.#pending = undefined;
		for (const notification of pending) this.#deliver(notification);
	}

	/**
	 * Re-establish every known child, parents before their children, while the
	 * parent session is loaded or resumed again.
	 */
	announceAll(): void {
		for (const child of this.#children.values()) {
			this.#sendUpdate(child, {
				title: child.title,
				...(child.description ? { description: child.description } : {}),
			});
		}
	}

	/** Send each known child's current work state; called after a load/resume response. */
	reportStates(): void {
		for (const child of this.#children.values()) {
			this.#sendUpdate(child, { state: child.state });
		}
	}

	dispose(): void {
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers.length = 0;
		this.#children.clear();
		this.#agentIdByChildSessionId.clear();
	}

	#handleLifecycle(payload: SubagentLifecyclePayload): void {
		const existing = this.#children.get(payload.id);
		if (existing) {
			const description =
				payload.description && payload.description !== existing.description ? payload.description : undefined;
			if (description) existing.description = description;
			if (payload.status === "started") {
				existing.runs++;
				if (existing.activeRuns === 0) {
					existing.liveMessageId = undefined;
					existing.liveMessageProgress = undefined;
				}
				existing.activeRuns++;
				existing.awaitingAssignment = true;
				existing.state = { state: "running" };
			} else {
				existing.activeRuns = Math.max(0, existing.activeRuns - 1);
				if (existing.activeRuns > 0) {
					if (description) this.#sendUpdate(existing, { description });
					return;
				}
				existing.state = IDLE_STATE_BY_LIFECYCLE[payload.status];
				this.#emitChildTelemetry(existing);
			}
			this.#sendUpdate(existing, { ...(description ? { description } : {}), state: existing.state });
			if (this.#protocolVersion >= 2) {
				this.#sendChildStateUpdate(existing, existing.state);
			}
			return;
		}
		if (payload.status !== "started") return;
		const ref = AgentRegistry.global().get(payload.id);
		const parentAgentId = ref?.parentId;
		const parentSessionId =
			parentAgentId === this.#session.getAgentId()
				? this.#protocolSessionId
				: parentAgentId === undefined
					? undefined
					: this.#children.get(parentAgentId)?.sessionId;
		if (parentSessionId === undefined) return;
		const childSessionId = `${this.#protocolSessionId}/${payload.id}`;
		const child: ChildStream = {
			agentId: payload.id,
			sessionId: childSessionId,
			parentSessionId,
			title: payload.id,
			description: payload.description,
			state: { state: "running" },
			toolArgsById: new Map(),
			runs: 1,
			activeRuns: 1,
			awaitingAssignment: true,
			turnErrorEmitted: false,
			configPublished: false,
			settledMessageTimestamps: new Set(),
			cwd: ref?.session?.sessionManager.getCwd(),
			liveMessageId: undefined,
			liveMessageProgress: undefined,
		};
		this.#children.set(payload.id, child);
		this.#agentIdByChildSessionId.set(childSessionId, payload.id);
		this.#sendUpdate(child, {
			title: child.title,
			...(child.description ? { description: child.description } : {}),
			state: child.state,
		});
		if (this.#protocolVersion >= 2) {
			this.#sendChildStateUpdate(child, child.state);
		}
		this.#emitChildConfigIfAvailable(child);
	}

	#handleEvent(payload: SubagentEventPayload): void {
		const child = this.#children.get(payload.id);
		if (!child) return;
		child.cwd ??= AgentRegistry.global().get(payload.id)?.session?.sessionManager.getCwd();
		if (!child.configPublished) {
			this.#emitChildConfigIfAvailable(child);
		}
		for (const notification of this.#mapChildEvent(child, payload.event)) {
			this.#deliver(notification);
		}
		if (payload.event.type === "agent_end") {
			this.#emitChildTelemetry(child);
		}
	}

	#emitChildConfigIfAvailable(child: ChildStream): void {
		const childSession = AgentRegistry.global().get(child.agentId)?.session as Partial<AgentSession> | undefined;
		if (!childSession) return;
		const configOptions = buildChildConfigOptions(childSession);
		if (configOptions.length === 0) return;
		child.configPublished = true;
		this.#deliver({
			sessionId: child.sessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions,
			},
		});
	}

	#emitChildTelemetry(child: ChildStream): void {
		const childSession = AgentRegistry.global().get(child.agentId)?.session as Partial<AgentSession> | undefined;
		if (!childSession) return;
		if (!child.configPublished) {
			this.#emitChildConfigIfAvailable(child);
		}
		const contextUsage =
			typeof childSession.getContextUsage === "function" ? childSession.getContextUsage() : undefined;
		if (!contextUsage) return;
		const cost = childSession.sessionManager?.getUsageStatistics().cost ?? 0;
		this.#deliver({
			sessionId: child.sessionId,
			update: {
				sessionUpdate: "usage_update",
				size: contextUsage.contextWindow,
				used: contextUsage.tokens ?? 0,
				...(cost > 0 ? { cost: { amount: cost, currency: "USD" } } : {}),
			},
		});
	}

	#mapChildEvent(child: ChildStream, event: AgentSessionEvent): SessionNotification[] {
		if (event.type === "message_start" && event.message.role === "assistant") child.awaitingAssignment = false;
		if (event.type === "message_end" && event.message.role === "user") {
			if (!child.awaitingAssignment || event.message.attribution !== "agent") return [];
			child.awaitingAssignment = false;
			const content = event.message.content;
			return [
				{
					sessionId: child.sessionId,
					update: {
						sessionUpdate: "session_message",
						messageId: `assignment:${child.sessionId}:${child.runs}`,
						senderSessionId: child.parentSessionId,
						recipientSessionId: child.sessionId,
						content: mapUserContentToAcpBlocks(content),
					},
				},
			];
		}
		if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
			child.toolArgsById.set(event.toolCallId, event.args);
		}
		if (
			(event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
			event.message.role === "assistant" &&
			child.settledMessageTimestamps.has(event.message.timestamp)
		) {
			if (event.type === "message_end") child.settledMessageTimestamps.delete(event.message.timestamp);
			return [];
		}
		if (event.type === "agent_start") child.turnErrorEmitted = false;
		const fallback = event.type === "agent_end" ? this.#endOfTurnFallback(child, event) : [];
		prepareLiveAssistantMessage(child, event);
		const notifications = mapAgentSessionEventToAcpSessionUpdates(event, child.sessionId, {
			getMessageId: message => getLiveMessageId(child, message),
			getMessageProgress: message => getLiveMessageProgress(child, message),
			getToolArgs: toolCallId => child.toolArgsById.get(toolCallId),
			resolveImageData: data => resolveImageDataSync(this.#blobs, data),
			cwd: child.cwd,
			sessionMessages: this.#routing,
		});
		if (event.type === "tool_execution_end") child.toolArgsById.delete(event.toolCallId);
		clearLiveAssistantMessageAfterEvent(child, event);
		if (event.type === "agent_end") {
			child.liveMessageId = undefined;
			child.liveMessageProgress = undefined;
		}
		if (event.type === "message_update" && event.assistantMessageEvent.type === "error" && notifications.length > 0) {
			child.turnErrorEmitted = true;
		}
		return [...notifications, ...fallback];
	}

	#endOfTurnFallback(
		child: ChildStream,
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): SessionNotification[] {
		const lastAssistant = event.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		if (!lastAssistant) return [];
		if (child.liveMessageProgress) child.settledMessageTimestamps.add(lastAssistant.timestamp);
		const texts: string[] = [];
		const progress = child.liveMessageProgress;
		const answer = extractAssistantMessageText(lastAssistant);
		if (progress && !progress.textEmitted && answer) {
			progress.textEmitted = true;
			texts.push(answer);
		}
		if (
			lastAssistant.stopReason === "error" &&
			lastAssistant.errorMessage &&
			!isSilentAbort(lastAssistant) &&
			!child.turnErrorEmitted
		) {
			child.turnErrorEmitted = true;
			texts.push(lastAssistant.errorMessage);
		}
		const messageId = child.liveMessageId ?? crypto.randomUUID();
		return texts.map(text => ({
			sessionId: child.sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId },
		}));
	}

	#sendUpdate(child: ChildStream, patch: { title?: string; description?: string; state?: SubagentWorkState }): void {
		this.#deliver({
			sessionId: child.parentSessionId,
			update: { sessionUpdate: "subagent_update", sessionId: child.sessionId, ...patch },
		});
	}

	#sendChildStateUpdate(child: ChildStream, state: SubagentWorkState): void {
		if (state.state === "running") {
			this.#deliver({
				sessionId: child.sessionId,
				update: { sessionUpdate: "state_update", state: "running" },
			});
			return;
		}
		if (state.state === "requires_action") {
			this.#deliver({
				sessionId: child.sessionId,
				update: { sessionUpdate: "state_update", state: "requires_action" },
			});
			return;
		}
		if (state.state === "idle") {
			this.#deliver({
				sessionId: child.sessionId,
				update: {
					sessionUpdate: "state_update",
					state: "idle",
					...(state.stopReason !== undefined ? { stopReason: state.stopReason } : {}),
					...(state.error ? { error: state.error } : {}),
				},
			});
		}
	}

	#deliver(notification: SessionNotification): void {
		if (this.#pending) {
			this.#pending.push(notification);
			return;
		}
		this.#sendNotification(notification).catch(error => {
			logger.warn("Failed to deliver ACP subagent update", { error: String(error) });
		});
	}
}

function buildChildConfigOptions(session: Partial<AgentSession>): SessionConfigOption[] {
	const options: SessionConfigOption[] = [];
	const model = session.model;
	if (model) {
		const modelId = `${model.provider}/${model.id}`;
		options.push({
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: modelId,
			options: [{ value: modelId, name: model.name, description: modelId }],
		});
	}
	const thinkingLevel = session.thinkingLevel;
	if (thinkingLevel) {
		options.push({
			id: "thinking",
			name: "Thinking",
			category: "thought_level",
			type: "select",
			currentValue: thinkingLevel,
			options: [{ value: thinkingLevel, name: thinkingLevel }],
		});
	}
	return options;
}

function mapUserContentToAcpBlocks(content: string | UserContentBlock[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map(block =>
		block.type === "video"
			? {
					type: "resource_link",
					uri: block.sourcePath,
					name: block.videoId,
					mimeType: block.mimeType,
				}
			: block,
	);
}
