/**
 * Goal mode controller for ACP sessions (`omp acp`).
 *
 * The durable goal lifecycle (create/replace/resume/pause/drop/complete,
 * usage accounting, persistence) lives in `GoalRuntime`. This controller adds
 * ACP-specific ownership:
 * - toggling the hidden `goal` tool in the session's active toolset,
 * - handling `/goal` slash commands (including T3 Code's `/goal clear` alias),
 * - keeping an ACP prompt turn open across automatic goal continuation turns
 *   until the goal completes, pauses, hits budget, stalls, or is cancelled,
 * - restoring journaled goals when an ACP session is loaded or resumed.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { renderGuidedGoalInterview } from "../../goals/guided-interview";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "../../goals/settings";
import { type GoalModeState, goalContinuationActivity, goalFromModeData } from "../../goals/state";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import { commandConsumed, usage } from "../../slash-commands/helpers/parse";
import type { SlashCommandResult, SlashCommandRuntime } from "../../slash-commands/types";
import type { Goal } from "../../tools/details/goal";
import { formatCoarseDuration } from "../view-model/chrome/format";

/** `goal.continuationModes` value that enables automatic continuation for ACP hosts. */
export const ACP_GOAL_CONTINUATION_MODE = "acp";

export type AcpGoalSubcommand = "set" | "show" | "pause" | "resume" | "drop" | "budget";

const GOAL_ALREADY_ACTIVE =
	"Goal mode is already active. Use /goal set <objective> to replace it, or /goal drop to start over.";
const GOAL_RESUME_FIRST = "Resume the current goal first, or drop it before setting a new objective.";

export interface AcpGoalWirePayload {
	objective: string;
	status: Goal["status"];
	tokensUsed: number;
	tokenBudget?: number;
	timeUsedSeconds: number;
}

export function serializeAcpGoalUpdate(state: GoalModeState | undefined): AcpGoalWirePayload | null {
	const goal = state?.goal;
	if (!goal || goal.status === "dropped") return null;
	return {
		objective: goal.objective,
		status: goal.status,
		tokensUsed: goal.tokensUsed,
		...(goal.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
		timeUsedSeconds: goal.timeUsedSeconds,
	};
}

export function parseAcpGoalArgs(args: string): {
	sub: AcpGoalSubcommand | undefined;
	rest: string;
} {
	const trimmed = args.trim();
	if (!trimmed) return { sub: "show", rest: "" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { sub: undefined, rest: trimmed };
	const first = match[1].toLowerCase();
	const rest = match[2]?.trim() ?? "";
	switch (first) {
		case "set":
			return { sub: "set", rest };
		case "show":
		case "edit":
			return { sub: "show", rest };
		case "pause":
			return { sub: "pause", rest };
		case "resume":
			return { sub: "resume", rest };
		case "drop":
		case "clear":
			return { sub: "drop", rest };
		case "budget":
			return { sub: "budget", rest };
		default:
			return { sub: undefined, rest: trimmed };
	}
}

export function formatGoalDetails(state: GoalModeState | undefined): string {
	const goal = state?.goal;
	if (!goal) return "No goal set.";
	const used = goal.tokensUsed.toLocaleString();
	const budgetLine =
		goal.tokenBudget !== undefined
			? `${used} / ${goal.tokenBudget.toLocaleString()} (${Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()} left)`
			: `${used} (no budget)`;
	const lines = [
		`Objective: ${goal.objective}`,
		`Status: ${goal.status}${state?.enabled || goal.status === "paused" || goal.status === "complete" ? "" : " (paused)"}`,
		`Tokens: ${budgetLine}`,
		`Time spent: ${formatCoarseDuration(goal.timeUsedSeconds * 1000)}`,
	];
	return lines.join("\n");
}

export function hasSessionGoalRuntime(session: AgentSession): boolean {
	const candidate = session as Partial<AgentSession>;
	return typeof candidate.goalRuntime === "object" && candidate.goalRuntime !== null;
}

export interface AcpGoalControllerCallbacks {
	/** Called when `/goal clear` runs with no active/paused goal so clients can dismiss a completed banner. */
	onGoalCleared?: () => void;
}

export class AcpGoalController {
	readonly #session: AgentSession;
	readonly #callbacks: AcpGoalControllerCallbacks;
	/** Whether goal mode added `goal` to the live tool roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	/** Continuation turns submitted whose run has not reached its `agent_end`. */
	#pendingContinuationTurns = 0;
	#previousContinuationActivity: string | undefined;
	/** A continuation turn made no new progress; stop continuing until the user acts again. */
	#suppressContinuation = false;
	/** Set by a host cancel/close; prevents the aborted turn's `agent_end` from continuing. */
	#hostStopped = false;
	/** True while a continuation turn has been scheduled and not yet admitted or abandoned. */
	#continuationScheduled = false;
	/** Bumped on cancel/reconcile/dispose so stale async continuation tasks abort cleanly. */
	#continuationGeneration = 0;
	/** Serialized tool-set exit queue triggered by session events. */
	#exitTask: Promise<void> = Promise.resolve();
	#disposed = false;

	constructor(session: AgentSession, callbacks: AcpGoalControllerCallbacks = {}) {
		this.#session = session;
		this.#callbacks = callbacks;
	}

	get continuationPending(): boolean {
		return this.#continuationScheduled;
	}

	stopForHostAbort(): void {
		this.#hostStopped = true;
		this.#suppressContinuation = true;
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
	}

	dispose(): void {
		this.#disposed = true;
		this.stopForHostAbort();
	}

	async reconcile(options?: { preserveActiveGoal?: boolean }): Promise<void> {
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
		await this.#exitTask;
		await this.#exit();
		this.#session.setGoalModeState(undefined);
		const context = this.#session.sessionManager.buildSessionContext();
		const runtime = this.#session.goalRuntime;
		if (context.mode !== "goal" && context.mode !== "goal_paused") {
			runtime.clearAccounting();
			return;
		}
		const goal = cfgGoalEnabled.get(this.#session.settings) ? goalFromModeData(context.modeData) : undefined;
		if (!goal) {
			runtime.clearAccounting();
			this.#session.sessionManager.appendModeChange("none");
			return;
		}
		if (this.#session.restrictToolNames) {
			runtime.clearAccounting();
			return;
		}
		this.#session.setGoalModeState({ enabled: context.mode === "goal", mode: "active", goal });
		const restored = await runtime.onThreadResumed({ preserveActiveGoal: options?.preserveActiveGoal });
		if (!restored?.goal || !restored.enabled) return;
		const enabledTools = this.#session.getEnabledToolNames();
		this.#goalToolAddedByMode = !enabledTools.includes("goal");
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])], {
			modeSwitch: this.#goalToolAddedByMode,
		});
	}

	observeLifetimeEvent(event: AgentSessionEvent): void {
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			this.#resetContinuation();
			return;
		}
		if (event.type === "goal_updated") {
			const status = event.state?.goal.status;
			if (status === "dropped" || status === "paused") {
				this.#queueExit(() => this.#exit());
			}
		}
	}

	/**
	 * Handle `agent_end` at the end of an ACP prompt turn (after end-of-turn updates
	 * and idle drain). Returns `"continued"` when a goal continuation turn was scheduled
	 * inside the same ACP prompt turn, or `"done"` when the prompt turn should settle.
	 */
	async onAgentEnd(
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
		options: {
			cancelled: boolean;
			errored: boolean;
			onBeforeContinuation?: () => void;
			onContinuationAbandoned: () => void;
		},
	): Promise<"continued" | "done"> {
		await this.#exitTask;
		if (this.#pendingContinuationTurns > 0) {
			this.#pendingContinuationTurns--;
			const activity = goalContinuationActivity(event.messages);
			this.#suppressContinuation = activity.length === 0 || activity === this.#previousContinuationActivity;
			this.#previousContinuationActivity = activity;
		} else {
			this.#suppressContinuation = false;
			this.#previousContinuationActivity = undefined;
		}

		if (this.#session.getGoalModeState()?.mode === "exiting") {
			this.#journalCompletion();
			await this.#exit();
			return "done";
		}

		if (options.cancelled || options.errored) {
			return "done";
		}

		if (!this.#continuationWanted()) {
			return "done";
		}

		const prompt = this.#session.goalRuntime.buildContinuationPrompt();
		if (!prompt) {
			return "done";
		}

		options.onBeforeContinuation?.();
		this.#scheduleContinuationTurn(prompt, options.onContinuationAbandoned);
		return "continued";
	}

	async handleSlashCommand(
		args: string,
		runtime: SlashCommandRuntime,
		options?: {
			onContinuationAbandoned?: () => void;
		},
	): Promise<SlashCommandResult> {
		await this.#exitTask;
		const { sub, rest } = parseAcpGoalArgs(args);

		if (sub === "show") {
			await runtime.output(formatGoalDetails(this.#session.getGoalModeState()));
			return commandConsumed();
		}

		if (sub === "drop") {
			const current = this.#session.getGoalModeState();
			if (!current?.goal) {
				this.#callbacks.onGoalCleared?.();
				await runtime.output("No goal set.");
				return commandConsumed();
			}
			await this.#session.goalRuntime.dropGoal();
			await this.#exitTask;
			await runtime.output("Goal dropped.");
			return commandConsumed();
		}

		if (sub === "pause") {
			const current = this.#session.getGoalModeState();
			if (!current?.enabled) {
				await runtime.output(
					current?.goal.status === "paused" ? "Goal is already paused." : "No active goal to pause.",
				);
				return commandConsumed();
			}
			await this.#session.goalRuntime.pauseGoal();
			await this.#exit();
			await runtime.output("Goal mode paused.");
			return commandConsumed();
		}

		const blockedReason = this.#blockedReason();
		if (blockedReason) {
			await runtime.output(blockedReason);
			return commandConsumed({ failed: true });
		}

		if (sub === "resume") {
			const current = this.#session.getGoalModeState();
			if (current?.enabled && current.goal.status === "active") {
				this.#resetContinuation();
				if (this.#continuationWanted() && options?.onContinuationAbandoned) {
					const prompt = this.#session.goalRuntime.buildContinuationPrompt();
					if (prompt) {
						this.#scheduleContinuationTurn(prompt, options.onContinuationAbandoned);
						return commandConsumed({ agentInvoked: true });
					}
				}
				await runtime.output("Goal mode is already active.");
				return commandConsumed();
			}
			if (current?.goal.status !== "paused") {
				await runtime.output("No paused goal to resume.");
				return commandConsumed({ failed: true });
			}
			await this.#enter(() => this.#session.goalRuntime.resumeGoal());
			const resumed = this.#session.getGoalModeState();
			if (resumed?.enabled && resumed.goal.status === "active" && this.#continuationWanted()) {
				const prompt = this.#session.goalRuntime.buildContinuationPrompt();
				if (prompt && options?.onContinuationAbandoned) {
					this.#scheduleContinuationTurn(prompt, options.onContinuationAbandoned);
					return commandConsumed({ agentInvoked: true });
				}
			}
			await runtime.output(
				resumed?.goal.status === "budget-limited"
					? "Goal mode resumed (token budget reached; raise it with /goal budget <N|off>)."
					: "Goal mode resumed.",
			);
			return commandConsumed();
		}

		if (sub === "budget") {
			const current = this.#session.getGoalModeState();
			if (!current?.enabled) {
				await runtime.output(
					current?.goal.status === "paused" ? "Resume the goal before adjusting the budget." : "No active goal.",
				);
				return commandConsumed({ failed: true });
			}
			if (current.goal.status === "complete") {
				await runtime.output("Goal is already complete.");
				return commandConsumed();
			}
			const trimmed = rest.trim().toLowerCase();
			if (!trimmed) {
				return usage("Usage: /goal budget <positive-integer|off>", runtime);
			}
			let nextBudget: number | undefined;
			if (trimmed !== "off") {
				if (!/^\d+$/.test(trimmed)) {
					return usage("Goal budget must be a positive integer or `off`.", runtime);
				}
				const parsed = Number.parseInt(trimmed, 10);
				if (!Number.isSafeInteger(parsed) || parsed <= 0) {
					return usage("Goal budget must be a positive integer or `off`.", runtime);
				}
				nextBudget = parsed;
			}
			const wasBudgetLimited = current.goal.status === "budget-limited";
			const updated = await this.#session.goalRuntime.onBudgetMutated(nextBudget);
			this.#resetContinuation();
			await runtime.output(nextBudget === undefined ? "Goal budget cleared." : `Goal budget set to ${nextBudget}.`);
			if (
				wasBudgetLimited &&
				updated?.enabled &&
				updated.goal.status === "active" &&
				this.#continuationWanted() &&
				options?.onContinuationAbandoned
			) {
				const prompt = this.#session.goalRuntime.buildContinuationPrompt();
				if (prompt) {
					this.#scheduleContinuationTurn(prompt, options.onContinuationAbandoned);
					return commandConsumed({ agentInvoked: true });
				}
			}
			return commandConsumed();
		}

		// `/goal <objective>` or `/goal set <objective>`
		const objective = rest.trim();
		if (!objective) {
			return usage("Usage: /goal <objective>", runtime);
		}
		const current = this.#session.getGoalModeState();
		if (current?.goal.status === "paused") {
			await runtime.output(GOAL_RESUME_FIRST);
			return commandConsumed({ failed: true });
		}
		if (current?.enabled) {
			if (sub === "set") {
				const next = await this.#session.goalRuntime.replaceGoal({ objective });
				this.#session.setGoalModeState(next);
				this.#resetContinuation();
				return { prompt: objective };
			}
			await runtime.output(GOAL_ALREADY_ACTIVE);
			return commandConsumed({ failed: true });
		}
		await this.#enter(() => this.#session.goalRuntime.createGoal({ objective }));
		return { prompt: objective };
	}

	async startGuided(initial: string): Promise<string> {
		await this.#exitTask;
		const blockedReason = this.#blockedReason();
		if (blockedReason) throw new Error(blockedReason);
		const current = this.#session.getGoalModeState();
		if (current?.enabled) throw new Error(GOAL_ALREADY_ACTIVE);
		if (current?.goal.status === "paused") throw new Error(GOAL_RESUME_FIRST);
		const enabledTools = this.#session.getEnabledToolNames();
		if (!enabledTools.includes("goal")) {
			this.#goalToolAddedByMode = true;
			await this.#session.setActiveToolsByName([...enabledTools, "goal"], { modeSwitch: true });
		}
		return renderGuidedGoalInterview(initial);
	}

	#blockedReason(): string | undefined {
		if (!cfgGoalEnabled.get(this.#session.settings)) {
			return "Goal mode is disabled. Enable it in settings (goal.enabled).";
		}
		if (this.#session.getPlanModeState()?.enabled) {
			return "Exit plan mode before starting a goal.";
		}
		if (this.#session.restrictToolNames) {
			return "Goal mode is unavailable in a --no-tools session.";
		}
		return undefined;
	}

	async #enter(start: () => Promise<GoalModeState>): Promise<void> {
		const enabledTools = this.#session.getEnabledToolNames();
		const state = await start();
		this.#goalToolAddedByMode = this.#goalToolAddedByMode || !enabledTools.includes("goal");
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])], {
			modeSwitch: this.#goalToolAddedByMode,
		});
		this.#session.setGoalModeState(state);
		this.#resetContinuation();
	}

	async #exit(): Promise<void> {
		const ownedGoalTool = this.#goalToolAddedByMode;
		this.#goalToolAddedByMode = false;
		this.#resetContinuation();
		if (ownedGoalTool) {
			const liveTools = this.#session.getEnabledToolNames();
			if (liveTools.includes("goal")) {
				await this.#session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
			}
		}
	}

	#queueExit(exit: () => Promise<void>): void {
		this.#exitTask = this.#exitTask.then(exit).catch(error => {
			logger.warn("ACP goal controller exit failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	#journalCompletion(): void {
		const state = this.#session.getGoalModeState();
		this.#session.setGoalModeState(undefined);
		this.#session.sessionManager.appendModeChange("none");
		this.#session.sessionManager.appendCustomEntry("goal-completed", {
			objective: state?.goal.objective,
			tokensUsed: state?.goal.tokensUsed,
			tokenBudget: state?.goal.tokenBudget,
			timeUsedSeconds: state?.goal.timeUsedSeconds,
		});
	}

	#resetContinuation(): void {
		this.#pendingContinuationTurns = 0;
		this.#previousContinuationActivity = undefined;
		this.#suppressContinuation = false;
		this.#hostStopped = false;
	}

	#continuationWanted(): boolean {
		const session = this.#session;
		if (!cfgGoalContinuationModes.get(session.settings).includes(ACP_GOAL_CONTINUATION_MODE)) return false;
		if (this.#disposed || this.#hostStopped || this.#suppressContinuation || session.isDisposed) return false;
		if (session.getPlanModeState()?.enabled) return false;
		const state = session.getGoalModeState();
		return state?.enabled === true && state.goal.status === "active";
	}

	#scheduleContinuationTurn(prompt: string, onAbandoned: () => void): void {
		this.#continuationScheduled = true;
		const generation = this.#continuationGeneration;
		void (async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			await this.#session.waitForIdle();
			if (!this.#continuationScheduled || generation !== this.#continuationGeneration) {
				onAbandoned();
				return;
			}
			this.#continuationScheduled = false;
			const session = this.#session;
			const idle =
				!session.isStreaming &&
				!session.isRunActive &&
				!session.hasAdmittedSubmission &&
				session.queuedMessageCount === 0 &&
				!session.isSessionTransitioning;
			if (!idle || !this.#continuationWanted()) {
				onAbandoned();
				return;
			}
			this.#pendingContinuationTurns++;
			const unclaim = () => {
				this.#pendingContinuationTurns = Math.max(0, this.#pendingContinuationTurns - 1);
				onAbandoned();
			};
			session.promptCustomMessage({ customType: "goal-continuation", content: prompt, display: false }).then(
				dispatched => {
					if (!dispatched) unclaim();
				},
				error => {
					logger.warn("ACP goal continuation prompt failed", {
						error: error instanceof Error ? error.message : String(error),
					});
					unclaim();
				},
			);
		})().catch(error => {
			this.#continuationScheduled = false;
			logger.warn("ACP goal continuation scheduling failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			onAbandoned();
		});
	}
}
