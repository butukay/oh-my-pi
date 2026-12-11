import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { adaptSessionNotificationForV2, buildV2InitializeResponse } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-v2";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import {
	type AgentSideConnection,
	ClientSideConnection,
	ndJsonStream,
	type RequestPermissionWireRequest,
	type SessionNotification,
	zSessionNotification,
} from "@oh-my-pi/pi-utils/acp";

function testModel(id: string, name: string, provider: string): Model {
	return buildModel({
		id,
		name,
		api: "anthropic-messages",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	} as ModelSpec);
}

const TEST_MODEL = testModel("claude-sonnet-4-20250514", "Claude Sonnet", "anthropic");

interface FakeSessionHarness {
	session: AgentSession;
	emit: (event: AgentSessionEvent) => void;
	subagentEventBus: EventBus;
	sessionManager: SessionManager;
	onPrompt: (handler: (text: string) => Promise<void>) => void;
	onAbort: (handler: () => Promise<void>) => void;
	setStreaming: (streaming: boolean) => void;
}

function createFakeSession(cwd: string, sessionId = `sess-${crypto.randomUUID().slice(0, 8)}`): FakeSessionHarness {
	const sessionManager = SessionManager.inMemory(cwd);
	// Override session id deterministically for readable assertions.
	(sessionManager as unknown as { getSessionId: () => string }).getSessionId = () => sessionId;
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const subagentEventBus = new EventBus();
	const agentId = `acp:${sessionId}`;
	let streaming = false;
	let thinkingLevel = "medium";
	let promptHandler: (text: string) => Promise<void> = async () => {};
	let abortHandler: () => Promise<void> = async () => {};

	const emit = (event: AgentSessionEvent): void => {
		for (const listener of Array.from(listeners)) {
			listener(event);
		}
	};

	const session = {
		sessionId,
		sessionName: "Test Session",
		sessionManager,
		model: TEST_MODEL,
		modelRegistry: {
			awaitBackgroundRefresh: async () => {},
		},
		settings: Settings.isolated(),
		extensionRunner: undefined,
		setUsageFallbackConfirmer: () => {},
		get isStreaming() {
			return streaming;
		},
		get thinkingLevel() {
			return thinkingLevel;
		},
		getAgentId: () => agentId,
		getAvailableModels: () => [TEST_MODEL],
		getAvailableThinkingLevels: () => ["low", "medium", "high"],
		setModel: async () => {},
		setThinkingLevel: (level: string) => {
			thinkingLevel = level;
		},
		getContextUsage: () => ({
			tokens: 1234,
			contextWindow: 200_000,
			percent: 0.6,
		}),
		hydratePersistedSubagents: async () => {},
		getSubagentTreeSpend: () => ({ cost: 0.02, tokens: 1234 }),
		getAllToolNames: () => ["read", "write", "edit", "bash", "todo", "task"],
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
		subscribe: (fn: (event: AgentSessionEvent) => void) => {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
		prompt: async (text: string) => {
			streaming = true;
			try {
				await promptHandler(text);
			} finally {
				streaming = false;
			}
		},
		abort: async () => {
			streaming = false;
			await abortHandler();
		},
		waitForIdle: async () => {},
		drainAsyncJobDeliveriesForAcp: async () => false,
		dispose: async () => {},
		// Minimal slash-command discovery surface.
		getSkills: () => [],
		getPromptTemplates: () => [],
		getCustomCommands: () => [],
		effectiveExtensionRoots: [],
	} as unknown as AgentSession;

	return {
		session,
		emit,
		subagentEventBus,
		sessionManager,
		onPrompt: handler => {
			promptHandler = handler;
		},
		onAbort: handler => {
			abortHandler = handler;
		},
		setStreaming: value => {
			streaming = value;
		},
	};
}

function createMemoryConnection() {
	const updates: SessionNotification[] = [];
	const extNotifications: Array<{ method: string; params: Record<string, unknown> }> = [];
	const controller = new AbortController();
	const connection = {
		signal: controller.signal,
		closed: Promise.resolve(),
		sessionUpdate: async (notification: SessionNotification) => {
			updates.push(notification);
		},
		extNotification: async (method: string, params: Record<string, unknown>) => {
			extNotifications.push({ method, params });
		},
	} as unknown as AgentSideConnection;
	return { connection, updates, extNotifications, controller };
}

function createDuplexStreams() {
	const aToB = new TransformStream<Uint8Array, Uint8Array>();
	const bToA = new TransformStream<Uint8Array, Uint8Array>();
	const agentStream = ndJsonStream(bToA.writable, aToB.readable);
	const clientStream = ndJsonStream(aToB.writable, bToA.readable);
	return { agentStream, clientStream };
}

const tempDirs: string[] = [];
const registryCleanups: Array<() => void> = [];

afterEach(() => {
	while (registryCleanups.length > 0) {
		registryCleanups.pop()?.();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-v2-test-"));
	tempDirs.push(dir);
	return dir;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out waiting for condition");
		}
		await Bun.sleep(10);
	}
}

describe("ACP v2 protocol & T3 Code compatibility", () => {
	it("negotiates ACP v2 with T3 Code's initialize request and dispatches auth/login over the wire", async () => {
		const cwd = makeTempDir();
		const fake = createFakeSession(cwd);
		const { agentStream, clientStream } = createDuplexStreams();
		const receivedUpdates: SessionNotification[] = [];
		let agentRef: AcpAgent | undefined;

		createAcpConnection(
			agentStream,
			async () => ({
				session: fake.session,
				setToolUIContext: () => {},
				subagentEventBus: fake.subagentEventBus,
			}),
			undefined,
			agent => {
				agentRef = agent;
			},
		);

		const client = new ClientSideConnection(
			() => ({
				requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: async notification => {
					receivedUpdates.push(notification);
				},
			}),
			clientStream,
		);

		try {
			// Exact shape sent by T3 Code's effect-acp negotiating initialize request.
			const init = await client.initialize({
				protocolVersion: 2,
				info: { name: "t3-code", version: "0.1.15" },
				capabilities: {
					auth: { terminal: {} },
					elicitation: { form: {} },
				},
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					auth: { terminal: true },
					elicitation: { form: {} },
				},
				clientInfo: { name: "t3-code", version: "0.1.15" },
			});

			expect(init.protocolVersion).toBe(2);
			expect(init.info).toEqual(expect.objectContaining({ name: "omp", title: "omp" }));
			expect(init.agentInfo).toBeUndefined();
			expect(init.capabilities).toEqual(
				expect.objectContaining({
					session: expect.objectContaining({
						prompt: expect.objectContaining({ image: {}, embeddedContext: {} }),
						mcp: expect.objectContaining({ stdio: {}, http: {} }),
						fork: {},
						delete: {},
					}),
				}),
			);
			expect(init.authMethods).toEqual([
				expect.objectContaining({ type: "agent", methodId: "agent" }),
				expect.objectContaining({ type: "terminal", methodId: "terminal" }),
			]);
			expect(init._meta).toEqual({ steering: { supported: true } });

			// T3 Code v2 authenticates via `auth/login`.
			await expect(agentRef!.authenticate({ methodId: "agent" })).resolves.toEqual({});
		} finally {
			await agentRef?.dispose();
		}
	});

	it("returns v2 configOptions with configId, handles v2 prompt lifecycle (user_message -> running -> idle), and adapts tools & plans", async () => {
		const cwd = makeTempDir();
		const fake = createFakeSession(cwd, "root-v2");
		const { connection, updates } = createMemoryConnection();
		const agent = new AcpAgent(connection, async () => ({
			session: fake.session,
			setToolUIContext: () => {},
			subagentEventBus: fake.subagentEventBus,
		}));

		try {
			const init = await agent.initialize({
				protocolVersion: 2,
				info: { name: "t3-code", version: "0.1.15" },
				capabilities: { elicitation: { form: {} } },
			});
			expect(init.protocolVersion).toBe(2);

			const created = await agent.newSession({ cwd, mcpServers: [] });
			expect(created.sessionId).toBe("root-v2");
			expect(created.modes).toBeUndefined();
			expect(
				created.configOptions?.every(option => typeof option.configId === "string" && option.id === undefined),
			).toBe(true);

			// Switching mode via setSessionConfigOption returns v2 configId entries and emits no v1 current_mode_update.
			const updatedConfig = await agent.setSessionConfigOption({
				sessionId: "root-v2",
				configId: "mode",
				type: "id",
				value: "default",
			});
			expect(updatedConfig.configOptions.every(option => typeof option.configId === "string")).toBe(true);
			expect(updates.some(n => n.update.sessionUpdate === "current_mode_update")).toBe(false);

			fake.onPrompt(async () => {
				const assistantMsg = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "Done!" }],
					api: "anthropic-messages" as const,
					provider: "anthropic" as const,
					model: TEST_MODEL.id,
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: Date.now(),
				};
				fake.emit({ type: "agent_start" } as AgentSessionEvent);
				fake.emit({
					type: "tool_execution_start",
					toolCallId: "tc-edit-1",
					toolName: "edit",
					args: { path: "src/app.ts" },
				} as AgentSessionEvent);
				fake.emit({
					type: "tool_execution_end",
					toolCallId: "tc-edit-1",
					toolName: "edit",
					isError: false,
					result: {
						content: [{ type: "text", text: "Updated src/app.ts" }],
						details: { path: path.join(cwd, "src/app.ts"), oldText: "old", newText: "new" },
					},
				} as AgentSessionEvent);
				fake.emit({
					type: "tool_execution_end",
					toolCallId: "tc-todo-1",
					toolName: "todo",
					isError: false,
					result: {
						content: [{ type: "text", text: "ok" }],
						details: {
							phases: [{ name: "Phase 1", tasks: [{ content: "Implement ACP v2", status: "in_progress" }] }],
						},
					},
				} as AgentSessionEvent);
				fake.emit({ type: "message_start", message: assistantMsg } as AgentSessionEvent);
				fake.emit({
					type: "message_update",
					message: assistantMsg,
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Done!", partial: assistantMsg },
				} as AgentSessionEvent);
				fake.emit({ type: "message_end", message: assistantMsg } as AgentSessionEvent);
				fake.emit({ type: "agent_end", messages: [assistantMsg] } as AgentSessionEvent);
			});

			// ACP v2 `session/prompt` returns `{}` immediately once accepted.
			const promptResponse = await agent.prompt({
				sessionId: "root-v2",
				prompt: [{ type: "text", text: "Implement ACP v2" }],
			});
			expect(promptResponse).toEqual({});

			await waitUntil(() =>
				updates.some(
					n => n.sessionId === "root-v2" && n.update.sessionUpdate === "state_update" && n.update.state === "idle",
				),
			);

			const rootKinds = updates.filter(n => n.sessionId === "root-v2").map(n => n.update.sessionUpdate);
			expect(rootKinds).toContain("user_message");
			expect(rootKinds).toContain("state_update");
			expect(rootKinds).toContain("tool_call_update");
			expect(rootKinds).not.toContain("tool_call");
			expect(rootKinds).toContain("plan_update");
			expect(rootKinds).not.toContain("plan");

			// user_message precedes running state_update, which precedes idle state_update.
			const userIdx = updates.findIndex(n => n.update.sessionUpdate === "user_message");
			const runningIdx = updates.findIndex(
				n => n.update.sessionUpdate === "state_update" && n.update.state === "running",
			);
			const idleIdx = updates.findIndex(n => n.update.sessionUpdate === "state_update" && n.update.state === "idle");
			expect(userIdx).toBeGreaterThanOrEqual(0);
			expect(runningIdx).toBeGreaterThan(userIdx);
			expect(idleIdx).toBeGreaterThan(runningIdx);

			// Every chunk carries a non-empty messageId in v2.
			for (const n of updates) {
				if (n.update.sessionUpdate === "agent_message_chunk" || n.update.sessionUpdate === "agent_thought_chunk") {
					expect(typeof n.update.messageId).toBe("string");
					expect(n.update.messageId!.length).toBeGreaterThan(0);
				}
				expect(zSessionNotification.safeParse(n).success).toBe(true);
			}

			// Diff content uses v2 changes + unified patch shape.
			const editEnd = updates.find(
				n =>
					n.update.sessionUpdate === "tool_call_update" &&
					n.update.toolCallId === "tc-edit-1" &&
					n.update.status === "completed",
			);
			expect(editEnd?.update.sessionUpdate).toBe("tool_call_update");
			if (editEnd?.update.sessionUpdate === "tool_call_update") {
				const diffBlock = editEnd.update.content?.find(c => c.type === "diff");
				expect(diffBlock).toEqual(
					expect.objectContaining({
						type: "diff",
						changes: [{ operation: "modify", path: path.join(cwd, "src/app.ts") }],
						patch: expect.objectContaining({ format: "unified", text: expect.stringContaining("+new") }),
					}),
				);
			}

			// Plan update uses v2 items shape.
			const planUpdate = updates.find(n => n.update.sessionUpdate === "plan_update");
			expect(planUpdate?.update).toEqual({
				sessionUpdate: "plan_update",
				plan: {
					type: "items",
					planId: "todos",
					entries: [{ content: "Implement ACP v2", priority: "medium", status: "in_progress" }],
				},
			});

			// Compaction lifecycle maps to ACP v2 `compaction_update`.
			fake.emit({ type: "auto_compaction_start", reason: "threshold", action: "snapcompact" });
			fake.emit({
				type: "auto_compaction_end",
				action: "snapcompact",
				result: undefined,
				aborted: false,
				willRetry: false,
				skipped: false,
			});
			await waitUntil(() => updates.filter(n => n.update.sessionUpdate === "compaction_update").length === 2);
			const compactions = updates.filter(n => n.update.sessionUpdate === "compaction_update").map(n => n.update);
			expect(compactions[0]).toEqual(expect.objectContaining({ status: "in_progress" }));
			expect(compactions[1]).toEqual(expect.objectContaining({ status: "completed" }));
		} finally {
			await agent.dispose();
		}
	});

	it("exposes subagents automatically under ACP v2 (subagent_update, session_message, child config/usage, nested children, and per-child cancel)", async () => {
		const cwd = makeTempDir();
		const fake = createFakeSession(cwd, "root-sub");
		const { connection, updates } = createMemoryConnection();
		const agent = new AcpAgent(connection, async () => ({
			session: fake.session,
			setToolUIContext: () => {},
			subagentEventBus: fake.subagentEventBus,
		}));

		try {
			// T3 Code does NOT advertise `clientCapabilities.subagents` — it negotiates ACP v2.
			await agent.initialize({
				protocolVersion: 2,
				info: { name: "t3-code", version: "0.1.15" },
				capabilities: {},
			});
			await agent.newSession({ cwd, mcpServers: [] });
			// Activate bootstrap / subagent streams (mirrors prompt or post-bootstrap guard).
			fake.onPrompt(async () => {
				fake.emit({ type: "agent_end", messages: [] } as AgentSessionEvent);
			});
			await agent.prompt({ sessionId: "root-sub", prompt: [{ type: "text", text: "go" }] });
			await waitUntil(() =>
				updates.some(
					n =>
						n.sessionId === "root-sub" && n.update.sessionUpdate === "state_update" && n.update.state === "idle",
				),
			);

			const registry = AgentRegistry.global();
			const childFake = createFakeSession(cwd, "child-internal-1");
			const workerRef = registry.register({
				id: "worker-1",
				displayName: "worker-1",
				kind: "sub",
				parentId: fake.session.getAgentId(),
				status: "running",
				session: childFake.session,
				sessionFile: null,
			});
			registry.register({
				id: "leaf-1",
				displayName: "leaf-1",
				kind: "sub",
				parentId: "worker-1",
				status: "running",
				session: null,
				sessionFile: null,
			});
			registryCleanups.push(() => {
				const w = registry.get("worker-1");
				if (w) registry.unregister("worker-1", w);
				const l = registry.get("leaf-1");
				if (l) registry.unregister("leaf-1", l);
			});

			// 1. Start worker-1
			fake.subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "worker-1",
				agent: "task",
				agentSource: "bundled",
				description: "Inspect repository",
				status: "started",
				index: 0,
			} satisfies SubagentLifecyclePayload);

			// 2. Delegated prompt + child tool + assistant reply + agent_end
			fake.subagentEventBus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
				id: "worker-1",
				event: {
					type: "message_end",
					message: { role: "user", attribution: "agent", content: "Check src/index.ts", timestamp: Date.now() },
				} as unknown as AgentSessionEvent,
			} satisfies SubagentEventPayload);

			fake.subagentEventBus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
				id: "worker-1",
				event: {
					type: "tool_execution_start",
					toolCallId: "child-tc-1",
					toolName: "bash",
					args: { command: "echo hi" },
				} as AgentSessionEvent,
			} satisfies SubagentEventPayload);

			const childAssistant = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "Checked!" }],
				api: "anthropic-messages" as const,
				provider: "anthropic" as const,
				model: TEST_MODEL.id,
				usage: {
					input: 5,
					output: 3,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 8,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: Date.now(),
			};
			fake.subagentEventBus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
				id: "worker-1",
				event: { type: "message_start", message: childAssistant } as AgentSessionEvent,
			} satisfies SubagentEventPayload);
			fake.subagentEventBus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
				id: "worker-1",
				event: {
					type: "message_update",
					message: childAssistant,
					assistantMessageEvent: {
						type: "text_delta",
						contentIndex: 0,
						delta: "Checked!",
						partial: childAssistant,
					},
				} as AgentSessionEvent,
			} satisfies SubagentEventPayload);
			fake.subagentEventBus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
				id: "worker-1",
				event: { type: "agent_end", messages: [childAssistant] } as AgentSessionEvent,
			} satisfies SubagentEventPayload);

			// 3. Nested grandchild announces under worker-1's child session id
			fake.subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "leaf-1",
				agent: "task",
				agentSource: "bundled",
				description: "Nested helper",
				status: "started",
				index: 1,
			} satisfies SubagentLifecyclePayload);

			// 4. Complete worker-1
			fake.subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "worker-1",
				agent: "task",
				agentSource: "bundled",
				status: "completed",
				index: 0,
			} satisfies SubagentLifecyclePayload);

			await waitUntil(() =>
				updates.some(
					n =>
						n.sessionId === "root-sub" &&
						n.update.sessionUpdate === "subagent_update" &&
						n.update.sessionId === "root-sub/worker-1" &&
						n.update.state?.state === "idle",
				),
			);

			// Parent subagent_update announcement + completion
			const workerAnnouncements = updates.filter(
				n =>
					n.sessionId === "root-sub" &&
					n.update.sessionUpdate === "subagent_update" &&
					n.update.sessionId === "root-sub/worker-1",
			);
			expect(workerAnnouncements[0]?.update).toEqual({
				sessionUpdate: "subagent_update",
				sessionId: "root-sub/worker-1",
				title: "worker-1",
				description: "Inspect repository",
				state: { state: "running" },
			});
			expect(workerAnnouncements.at(-1)?.update).toEqual({
				sessionUpdate: "subagent_update",
				sessionId: "root-sub/worker-1",
				state: { state: "idle", stopReason: "end_turn" },
			});

			// Child session received delegated prompt, v2 tool_call_update, model config, usage, and idle state_update
			const childUpdates = updates.filter(n => n.sessionId === "root-sub/worker-1").map(n => n.update);
			expect(childUpdates.some(u => u.sessionUpdate === "session_message" && u.senderSessionId === "root-sub")).toBe(
				true,
			);
			expect(childUpdates.some(u => u.sessionUpdate === "tool_call_update" && u.toolCallId === "child-tc-1")).toBe(
				true,
			);
			expect(childUpdates.some(u => u.sessionUpdate === "tool_call")).toBe(false);
			expect(
				childUpdates.some(
					u =>
						u.sessionUpdate === "config_option_update" &&
						u.configOptions.some(
							opt => opt.configId === "model" && opt.currentValue === `${TEST_MODEL.provider}/${TEST_MODEL.id}`,
						),
				),
			).toBe(true);
			expect(childUpdates.some(u => u.sessionUpdate === "usage_update" && u.used === 1234)).toBe(true);
			expect(
				childUpdates.some(
					u => u.sessionUpdate === "state_update" && u.state === "idle" && u.stopReason === "end_turn",
				),
			).toBe(true);

			// Nested grandchild announced on parent child's session id
			expect(
				updates.some(
					n =>
						n.sessionId === "root-sub/worker-1" &&
						n.update.sessionUpdate === "subagent_update" &&
						n.update.sessionId === "root-sub/leaf-1",
				),
			).toBe(true);

			// Per-child cancellation via `session/cancel`
			let abortCalled = 0;
			childFake.onAbort(async () => {
				abortCalled++;
			});
			const releaseSpy = spyOn(AgentLifecycleManager.global(), "release").mockResolvedValueOnce(undefined as never);
			try {
				await agent.cancel({ sessionId: "root-sub/worker-1" });
				expect(releaseSpy).toHaveBeenCalledWith("worker-1", workerRef, { tombstone: true });
				expect(abortCalled).toBe(1);
			} finally {
				releaseSpy.mockRestore();
			}
		} finally {
			await agent.dispose();
		}
	});

	it("settles v2 prompt turns cleanly on cancel and adapts permission requests to v2 subject shape", async () => {
		const cwd = makeTempDir();
		const fake = createFakeSession(cwd, "root-cancel");
		const { connection, updates } = createMemoryConnection();
		const agent = new AcpAgent(connection, async () => ({
			session: fake.session,
			setToolUIContext: () => {},
			subagentEventBus: fake.subagentEventBus,
		}));

		try {
			await agent.initialize({ protocolVersion: 2, info: { name: "t3-code", version: "0.1.15" }, capabilities: {} });
			await agent.newSession({ cwd, mcpServers: [] });

			const gate = Promise.withResolvers<void>();
			fake.onPrompt(async () => {
				fake.emit({ type: "agent_start" } as AgentSessionEvent);
				await gate.promise;
			});
			fake.onAbort(async () => {
				gate.resolve();
			});

			const resp = await agent.prompt({
				sessionId: "root-cancel",
				prompt: [{ type: "text", text: "long task" }],
			});
			expect(resp).toEqual({});

			await waitUntil(() =>
				updates.some(n => n.update.sessionUpdate === "state_update" && n.update.state === "running"),
			);

			await agent.cancel({ sessionId: "root-cancel" });
			await waitUntil(() =>
				updates.some(
					n =>
						n.update.sessionUpdate === "state_update" &&
						n.update.state === "idle" &&
						n.update.stopReason === "cancelled",
				),
			);

			// Verify v2 permission request bridge shape
			let sentPermission: RequestPermissionWireRequest | undefined;
			const permConn = {
				requestPermissionWithCancel: (req: RequestPermissionWireRequest) => {
					sentPermission = req;
					return {
						promise: Promise.resolve({ outcome: { outcome: "selected" as const, optionId: "allow" } }),
						cancel: () => {},
					};
				},
			} as unknown as AgentSideConnection;
			const bridge = createAcpClientBridge(permConn, "root-cancel", undefined, () => process.cwd(), 2);
			const outcome = await bridge.requestPermission!(
				{ toolCallId: "tc-perm", toolName: "bash", title: "$ rm -rf /tmp/x", kind: "execute" },
				[{ optionId: "allow", name: "Allow", kind: "allow_once" }],
				undefined,
			);
			expect(outcome).toEqual({ outcome: "selected", optionId: "allow", kind: "allow_once" });
			expect(sentPermission).toEqual({
				sessionId: "root-cancel",
				title: "$ rm -rf /tmp/x",
				subject: {
					type: "tool_call",
					toolCall: { toolCallId: "tc-perm", title: "$ rm -rf /tmp/x", kind: "execute" },
				},
				options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
			});
		} finally {
			await agent.dispose();
		}
	});

	it("adapts available_commands_update and plan_removed cleanly in acp-v2 helpers", () => {
		const cmd = adaptSessionNotificationForV2({
			sessionId: "s1",
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: [
					{ name: "compact", description: "Compact", input: { hint: "optional instructions" } },
					{ name: "clear", description: "Clear" },
				],
			},
		});
		expect(cmd?.update).toEqual({
			sessionUpdate: "available_commands_update",
			availableCommands: [
				{ name: "compact", description: "Compact", input: { type: "text", hint: "optional instructions" } },
				{ name: "clear", description: "Clear" },
			],
		});

		const cleared = adaptSessionNotificationForV2({
			sessionId: "s1",
			update: { sessionUpdate: "plan", entries: [] },
		});
		expect(cleared?.update).toEqual({ sessionUpdate: "plan_removed", planId: "todos" });

		const initV2 = buildV2InitializeResponse({
			version: "19.5.0",
			supportsTerminalAuth: false,
			terminalAuthFlag: "--acp-terminal-auth",
		});
		expect(initV2.protocolVersion).toBe(2);
		expect(initV2.authMethods).toHaveLength(1);
	});
});
