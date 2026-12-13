import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "@oh-my-pi/pi-coding-agent/goals/settings";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { type AcpGoalWirePayload, parseAcpGoalArgs } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-goal";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";

function testModel(): Model {
	return buildModel({
		id: "claude-sonnet-4-20250514",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	} as ModelSpec);
}

function makeAssistantEndMessage(text: string, toolCallName?: string): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (toolCallName) {
		content.push({
			type: "toolCall",
			id: `call-${crypto.randomUUID().slice(0, 6)}`,
			name: toolCallName,
			arguments: { step: text },
		});
	}
	content.push({ type: "text", text });
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-20250514",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

interface GoalTestHarness {
	agent: AcpAgent;
	session: AgentSession;
	sessionManager: SessionManager;
	goalRuntime: GoalRuntime;
	sessionUpdates: SessionNotification[];
	extNotifications: Array<{ method: string; params: Record<string, unknown> }>;
	getGoalUpdates: () => Array<{ sessionId: string; goal: AcpGoalWirePayload | null }>;
	getActiveTools: () => string[];
	onPrompt: (handler: (text: string) => Promise<void>) => void;
	onCustomPrompt: (handler: (content: string) => Promise<boolean>) => void;
	onAbort: (handler: () => Promise<void>) => void;
	emit: (event: AgentSessionEvent) => void;
	setStreaming: (value: boolean) => void;
}

function createHarness(options?: {
	settings?: Settings;
	sessionManager?: SessionManager;
	sessionId?: string;
}): GoalTestHarness {
	const cwd = "/tmp/acp-goal-test";
	const sessionId = options?.sessionId ?? `sess-${crypto.randomUUID().slice(0, 8)}`;
	const sessionManager = options?.sessionManager ?? SessionManager.inMemory(cwd);
	(sessionManager as unknown as { getSessionId: () => string }).getSessionId = () => sessionId;

	const settings = options?.settings ?? Settings.isolated();
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const sessionUpdates: SessionNotification[] = [];
	const extNotifications: Array<{ method: string; params: Record<string, unknown> }> = [];

	let goalModeState: GoalModeState | undefined;
	let activeTools = ["read", "write", "bash"];
	let streaming = false;
	let disposed = false;
	let promptHandler: (text: string) => Promise<void> = async () => {};
	let customPromptHandler: (content: string) => Promise<boolean> = async () => false;
	let abortHandler: () => Promise<void> = async () => {
		await goalRuntime.onTaskAborted({ reason: "interrupted" });
	};

	const emit = (event: AgentSessionEvent): void => {
		for (const listener of Array.from(listeners)) {
			listener(event);
		}
	};

	const goalRuntime = new GoalRuntime({
		getState: () => goalModeState,
		setState: next => {
			goalModeState = next;
		},
		getCurrentUsage: () => ({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }),
		emit: event => {
			if (event.type === "goal_updated") {
				emit({ type: "goal_updated", goal: event.goal, state: event.state });
			}
		},
		persist: (mode, state) => {
			sessionManager.appendModeChange(mode, state ? { goal: state.goal } : undefined);
		},
		sendHiddenMessage: async () => {},
	});

	const session = {
		sessionId,
		sessionName: "Goal Test Session",
		sessionManager,
		model: testModel(),
		modelRegistry: {
			awaitBackgroundRefresh: async () => {},
		},
		settings,
		goalRuntime,
		extensionRunner: undefined,
		customCommands: [],
		skills: [],
		restrictToolNames: false,
		setUsageFallbackConfirmer: () => {},
		get isStreaming() {
			return streaming;
		},
		get isRunActive() {
			return streaming;
		},
		get hasAdmittedSubmission() {
			return false;
		},
		get queuedMessageCount() {
			return 0;
		},
		get isSessionTransitioning() {
			return false;
		},
		get isDisposed() {
			return disposed;
		},
		get thinkingLevel() {
			return "medium";
		},
		getAgentId: () => `acp:${sessionId}`,
		getAvailableModels: () => [testModel()],
		getAvailableThinkingLevels: () => ["low", "medium", "high"],
		setModel: async () => {},
		setThinkingLevel: () => {},
		getContextUsage: () => ({ tokens: 100, contextWindow: 200_000, percent: 0.05 }),
		hydratePersistedSubagents: async () => {},
		getSubagentTreeSpend: () => ({ cost: 0, tokens: 0 }),
		getAllToolNames: () => [...activeTools, "goal"],
		getEnabledToolNames: () => [...activeTools],
		setActiveToolsByName: async (names: string[]) => {
			activeTools = [...names];
		},
		getGoalModeState: () => goalModeState,
		setGoalModeState: (next: GoalModeState | undefined) => {
			goalModeState = next;
		},
		getPlanModeState: () => ({ enabled: false }),
		setPlanModeState: () => {},
		enterPlanMode: async () => {},
		exitPlanMode: async () => {},
		registerSessionChangeCallback: () => {},
		setClientBridge: () => {},
		setHostMcpManager: () => {},
		setMcpServerInstructionsSource: () => {},
		subscribeCommandMetadataChanged: () => () => {},
		refreshMCPTools: async () => {},
		refreshSkillsAndCommands: async () => {},
		setSlashCommands: () => {},
		isSpotlightCompactionAvailable: () => false,
		subscribe: (fn: (event: AgentSessionEvent) => void) => {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
		prompt: async (text: string) => {
			await promptHandler(text);
			return true;
		},
		promptCustomMessage: async (message: { content: string }) => {
			return await customPromptHandler(message.content);
		},
		abort: async () => {
			await abortHandler();
		},
		waitForIdle: async () => {},
		drainAsyncJobDeliveriesForAcp: async () => false,
		dispose: async () => {
			disposed = true;
		},
	} as unknown as AgentSession;

	const connection = {
		signal: new AbortController().signal,
		sessionUpdate: async (notification: SessionNotification) => {
			sessionUpdates.push(notification);
		},
		extNotification: async (method: string, params: Record<string, unknown>) => {
			extNotifications.push({ method, params });
		},
		requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
	} as unknown as AgentSideConnection;

	const agent = new AcpAgent(connection, async () => session);

	return {
		agent,
		session,
		sessionManager,
		goalRuntime,
		sessionUpdates,
		extNotifications,
		getGoalUpdates: () =>
			extNotifications
				.filter(entry => entry.method === "_omp/goal/update")
				.map(entry => entry.params as { sessionId: string; goal: AcpGoalWirePayload | null }),
		getActiveTools: () => [...activeTools],
		onPrompt: handler => {
			promptHandler = handler;
		},
		onCustomPrompt: handler => {
			customPromptHandler = handler;
		},
		onAbort: handler => {
			abortHandler = handler;
		},
		emit,
		setStreaming: value => {
			streaming = value;
		},
	};
}

const activeAgents: AcpAgent[] = [];

afterEach(async () => {
	while (activeAgents.length > 0) {
		await activeAgents.pop()?.dispose();
	}
});

describe("parseAcpGoalArgs", () => {
	it("parses subcommands, aliases, and raw objectives", () => {
		expect(parseAcpGoalArgs("")).toEqual({ sub: "show", rest: "" });
		expect(parseAcpGoalArgs("show")).toEqual({ sub: "show", rest: "" });
		expect(parseAcpGoalArgs("edit")).toEqual({ sub: "show", rest: "" });
		expect(parseAcpGoalArgs("pause")).toEqual({ sub: "pause", rest: "" });
		expect(parseAcpGoalArgs("resume")).toEqual({ sub: "resume", rest: "" });
		expect(parseAcpGoalArgs("drop")).toEqual({ sub: "drop", rest: "" });
		expect(parseAcpGoalArgs("clear")).toEqual({ sub: "drop", rest: "" });
		expect(parseAcpGoalArgs("budget 50000")).toEqual({ sub: "budget", rest: "50000" });
		expect(parseAcpGoalArgs("set Ship feature X")).toEqual({ sub: "set", rest: "Ship feature X" });
		expect(parseAcpGoalArgs("Fix all failing tests")).toEqual({ sub: undefined, rest: "Fix all failing tests" });
	});
});

describe("ACP /goal support", () => {
	it("advertises /goal in available slash commands", async () => {
		const commands = await buildAvailableSlashCommands(
			{
				customCommands: [],
				skills: [],
				sessionManager: { getCwd: () => process.cwd() },
				setSlashCommands: () => {},
				isSpotlightCompactionAvailable: () => false,
			} as never,
			{
				setPlanMode: true,
				reviewPlan: false,
				runLoopCommand: false,
				runGoalCommand: true,
				startGuidedGoal: true,
				runTanCommand: false,
			},
			async () => [],
		);
		const goal = commands.find(command => command.name === "goal");
		expect(goal).toBeDefined();
		expect(goal?.source).toBe("builtin");
		expect(goal?.input).toEqual({ hint: "[objective]" });
	});

	it("runs /goal <objective>, continues automatically across turns, and settles on completion", async () => {
		const harness = createHarness();
		activeAgents.push(harness.agent);
		await harness.agent.initialize({ protocolVersion: 1 });
		const created = await harness.agent.newSession({ cwd: "/tmp/acp-goal-test", mcpServers: [] });

		const promptsSeen: string[] = [];
		const continuationsSeen: string[] = [];

		harness.onPrompt(async text => {
			promptsSeen.push(text);
			expect(harness.getActiveTools()).toContain("goal");
			const msg = makeAssistantEndMessage("Working on step 1", "bash");
			harness.emit({ type: "agent_end", messages: [msg] });
		});

		harness.onCustomPrompt(async content => {
			continuationsSeen.push(content);
			// Second turn completes the goal via GoalRuntime and yields final answer.
			await harness.goalRuntime.completeGoalFromTool();
			const msg = makeAssistantEndMessage("All done!", "goal");
			harness.emit({ type: "agent_end", messages: [msg] });
			return true;
		});

		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/goal Fix all tests" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(promptsSeen).toEqual(["Fix all tests"]);
		expect(continuationsSeen).toHaveLength(1);
		expect(continuationsSeen[0]).toContain("Fix all tests");
		// Goal tool was removed on exit and completion was journaled.
		expect(harness.getActiveTools()).not.toContain("goal");
		expect(harness.session.getGoalModeState()).toBeUndefined();

		const updates = harness.getGoalUpdates();
		expect(updates.some(u => u.goal?.status === "active" && u.goal.objective === "Fix all tests")).toBe(true);
		expect(updates.some(u => u.goal?.status === "complete")).toBe(true);
	});

	it("stops auto-continuing when a continuation turn stalls without progress", async () => {
		const harness = createHarness();
		activeAgents.push(harness.agent);
		await harness.agent.initialize({ protocolVersion: 1 });
		const created = await harness.agent.newSession({ cwd: "/tmp/acp-goal-test", mcpServers: [] });

		let continuationCount = 0;
		harness.onPrompt(async () => {
			harness.emit({ type: "agent_end", messages: [makeAssistantEndMessage("Initial pass", "read")] });
		});
		harness.onCustomPrompt(async () => {
			continuationCount++;
			// No tool calls -> empty activity digest -> stops after this turn.
			harness.emit({ type: "agent_end", messages: [makeAssistantEndMessage("Waiting for user")] });
			return true;
		});

		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/goal Keep working" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(continuationCount).toBe(1);
		expect(harness.session.getGoalModeState()?.goal.status).toBe("active");
	});

	it("supports /goal show, pause, resume, budget, set, and clear", async () => {
		const settings = Settings.isolated();
		cfgGoalContinuationModes.set(settings, ["interactive", "acp"]);
		const harness = createHarness({ settings });
		activeAgents.push(harness.agent);
		await harness.agent.initialize({ protocolVersion: 1 });
		const created = await harness.agent.newSession({ cwd: "/tmp/acp-goal-test", mcpServers: [] });

		const collectText = (fromIndex: number): string =>
			harness.sessionUpdates
				.slice(fromIndex)
				.filter(n => n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "text")
				.map(n =>
					n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "text"
						? n.update.content.text
						: "",
				)
				.join("");

		// 1. /goal show when unset
		let idx = harness.sessionUpdates.length;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "/goal" }] });
		expect(collectText(idx)).toContain("No goal set.");

		// 2. Start goal (stalls immediately so it remains active)
		harness.onPrompt(async () => {
			harness.emit({ type: "agent_end", messages: [makeAssistantEndMessage("Started")] });
		});
		harness.onCustomPrompt(async () => {
			harness.emit({ type: "agent_end", messages: [makeAssistantEndMessage("No-op")] });
			return true;
		});
		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/goal Build feature" }],
		});
		expect(harness.session.getGoalModeState()?.goal.objective).toBe("Build feature");

		// 3. /goal show reports active goal
		idx = harness.sessionUpdates.length;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "/goal show" }] });
		expect(collectText(idx)).toContain("Objective: Build feature");
		expect(collectText(idx)).toContain("Status: active");

		// 4. /goal budget sets and clears budget
		idx = harness.sessionUpdates.length;
		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/goal budget 25000" }],
		});
		expect(collectText(idx)).toContain("Goal budget set to 25000.");
		expect(harness.session.getGoalModeState()?.goal.tokenBudget).toBe(25000);

		// 5. /goal set replaces active goal
		const replacedPrompts: string[] = [];
		harness.onPrompt(async text => {
			replacedPrompts.push(text);
			harness.emit({ type: "agent_end", messages: [makeAssistantEndMessage("Replaced")] });
		});
		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/goal set Refactor API" }],
		});
		expect(replacedPrompts).toEqual(["Refactor API"]);
		expect(harness.session.getGoalModeState()?.goal.objective).toBe("Refactor API");

		// 6. /goal pause pauses goal and strips goal tool
		idx = harness.sessionUpdates.length;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "/goal pause" }] });
		expect(collectText(idx)).toContain("Goal mode paused.");
		expect(harness.session.getGoalModeState()?.goal.status).toBe("paused");
		expect(harness.getActiveTools()).not.toContain("goal");

		// 7. /goal resume reactivates goal and runs a continuation turn
		let resumedContinuations = 0;
		harness.onCustomPrompt(async () => {
			resumedContinuations++;
			harness.emit({ type: "agent_end", messages: [makeAssistantEndMessage("Resumed step")] });
			return true;
		});
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "/goal resume" }] });
		expect(resumedContinuations).toBe(1);
		expect(harness.session.getGoalModeState()?.goal.status).toBe("active");
		expect(harness.getActiveTools()).toContain("goal");

		// 8. /goal clear drops the goal and notifies null
		idx = harness.sessionUpdates.length;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "/goal clear" }] });
		expect(collectText(idx)).toContain("Goal dropped.");
		expect(harness.session.getGoalModeState()).toBeUndefined();
		expect(harness.getActiveTools()).not.toContain("goal");
		expect(harness.getGoalUpdates().at(-1)?.goal).toBeNull();
	});

	it("pauses active goal and stops continuation on session/cancel", async () => {
		const harness = createHarness();
		activeAgents.push(harness.agent);
		await harness.agent.initialize({ protocolVersion: 1 });
		const created = await harness.agent.newSession({ cwd: "/tmp/acp-goal-test", mcpServers: [] });

		let continuationCalled = false;
		const turnStarted = Promise.withResolvers<void>();
		harness.onPrompt(async () => {
			harness.setStreaming(true);
			turnStarted.resolve();
		});
		harness.onCustomPrompt(async () => {
			continuationCalled = true;
			return true;
		});
		harness.onAbort(async () => {
			harness.setStreaming(false);
			await harness.goalRuntime.onTaskAborted({ reason: "interrupted" });
			const aborted: AgentMessage = {
				...makeAssistantEndMessage("Interrupted"),
				stopReason: "aborted",
			};
			harness.emit({ type: "agent_end", messages: [aborted] });
		});

		const promptPromise = harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/goal Long autonomous task" }],
		});
		await turnStarted.promise;
		await harness.agent.cancel({ sessionId: created.sessionId });
		const response = await promptPromise;

		expect(response.stopReason).toBe("cancelled");
		expect(continuationCalled).toBe(false);
		expect(harness.session.getGoalModeState()?.goal.status).toBe("paused");
		expect(harness.getGoalUpdates().at(-1)?.goal?.status).toBe("paused");
	});

	it("respects goal.enabled = false", async () => {
		const settings = Settings.isolated();
		cfgGoalEnabled.set(settings, false);
		const harness = createHarness({ settings });
		activeAgents.push(harness.agent);
		await harness.agent.initialize({ protocolVersion: 1 });
		const created = await harness.agent.newSession({ cwd: "/tmp/acp-goal-test", mcpServers: [] });

		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/goal Disabled test" }],
		});

		const output = harness.sessionUpdates
			.filter(n => n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "text")
			.map(n =>
				n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "text"
					? n.update.content.text
					: "",
			)
			.join("");
		expect(output).toContain("Goal mode is disabled");
		expect(harness.session.getGoalModeState()).toBeUndefined();
	});
});
