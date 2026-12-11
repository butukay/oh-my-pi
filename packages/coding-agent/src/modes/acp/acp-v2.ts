import {
	type AuthMethod,
	type AvailableCommand,
	type ClientCapabilities,
	type InitializeRequest,
	type InitializeResponse,
	PROTOCOL_VERSION_V2,
	type RequestPermissionRequest,
	type RequestPermissionRequestV2,
	type SessionConfigOption,
	type SessionNotification,
	type SessionUpdate,
	type ToolCallContent,
} from "@oh-my-pi/pi-utils/acp";

const DEFAULT_PLAN_ID = "todos";

/**
 * Normalize capabilities from either ACP v1 (`clientCapabilities`) or ACP v2
 * (`capabilities`). T3 Code sends both during negotiation, putting v2-shaped
 * values (such as `auth: { terminal: {} }`) in `capabilities`.
 */
export function normalizeClientCapabilities(params: InitializeRequest): ClientCapabilities | undefined {
	const v1 = params.clientCapabilities;
	const v2 = params.capabilities;
	if (!v1 && !v2) return undefined;
	const v2TerminalAuth = v2?.auth?.terminal != null && v2.auth.terminal !== false;
	const v1TerminalAuth = v1?.auth?.terminal === true || (v1?.auth?.terminal != null && v1.auth.terminal !== false);
	return {
		...(v1?.fs || v2?.fs ? { fs: { ...v1?.fs, ...v2?.fs } } : {}),
		...(v1?.terminal !== undefined || v2?.terminal !== undefined ? { terminal: v2?.terminal ?? v1?.terminal } : {}),
		...(v1TerminalAuth || v2TerminalAuth ? { auth: { terminal: true } } : {}),
		...(v2?.elicitation !== undefined || v1?.elicitation !== undefined
			? { elicitation: v2?.elicitation ?? v1?.elicitation }
			: {}),
		...(v2?.subagents !== undefined || v1?.subagents !== undefined
			? { subagents: v2?.subagents ?? v1?.subagents }
			: {}),
		...(v1?._meta || v2?._meta ? { _meta: { ...v1?._meta, ...v2?._meta } } : {}),
	};
}

/** Build the ACP v2 `initialize` response expected by v2 clients such as T3 Code. */
export function buildV2InitializeResponse(input: {
	version: string;
	supportsTerminalAuth: boolean;
	terminalAuthFlag: string;
}): InitializeResponse {
	const authMethods: AuthMethod[] = [
		{
			type: "agent",
			methodId: "agent",
			name: "Use existing local credentials",
			description: "Authenticate via the provider keys/OAuth state already configured under ~/.omp.",
		},
	];
	if (input.supportsTerminalAuth) {
		authMethods.push({
			type: "terminal",
			methodId: "terminal",
			name: "Set up omp in terminal",
			description: "Launch the omp TUI to add provider keys and select models.",
			args: [input.terminalAuthFlag],
		});
	}
	return {
		protocolVersion: PROTOCOL_VERSION_V2,
		info: {
			name: "omp",
			title: "omp",
			version: input.version,
		},
		capabilities: {
			session: {
				prompt: {
					image: {},
					embeddedContext: {},
				},
				mcp: {
					stdio: {},
					http: {},
				},
				fork: {},
				delete: {},
			},
		},
		authMethods,
		_meta: {
			steering: { supported: true },
		},
	};
}

/** Convert v1 `SessionConfigOption` entries (`id`) into v2 wire entries (`configId` only, no `id`). */
export function toV2ConfigOptions(options: SessionConfigOption[]): SessionConfigOption[] {
	return options.map(option => {
		const { id, configId, ...rest } = option;
		return {
			...rest,
			configId: configId ?? id,
		} as unknown as SessionConfigOption;
	});
}

/** Convert v1 `AvailableCommand` entries (`input: { hint }`) into v2 entries (`input: { type: "text", hint }`). */
export function toV2AvailableCommands(commands: AvailableCommand[]): AvailableCommand[] {
	return commands.map(command => {
		if (!command.input) {
			return command;
		}
		if ("type" in command.input) {
			return command;
		}
		return {
			...command,
			input: { type: "text" as const, hint: command.input.hint },
		};
	});
}

function buildSimpleUnifiedDiff(path: string, oldText: string | null | undefined, newText: string): string {
	const oldLines = oldText ? oldText.split("\n") : [];
	const newLines = newText ? newText.split("\n") : [];
	const oldHeader = oldText == null ? "/dev/null" : `a/${path}`;
	const newHeader = `b/${path}`;
	const body: string[] = [
		`--- ${oldHeader}`,
		`+++ ${newHeader}`,
		`@@ -${oldLines.length > 0 ? 1 : 0},${oldLines.length} +${newLines.length > 0 ? 1 : 0},${newLines.length} @@`,
	];
	for (const line of oldLines) body.push(`-${line}`);
	for (const line of newLines) body.push(`+${line}`);
	return body.join("\n");
}

function toV2ToolCallContent(item: ToolCallContent): ToolCallContent {
	if (item.type !== "diff" || !("path" in item)) {
		return item;
	}
	const operation: "add" | "modify" = item.oldText == null ? "add" : "modify";
	const patchText = buildSimpleUnifiedDiff(item.path, item.oldText, item.newText);
	return {
		type: "diff",
		changes: [{ operation, path: item.path }],
		patch: { format: "unified", text: patchText },
		...(item._meta !== undefined ? { _meta: item._meta } : {}),
	};
}

function toV2ContentArray(content: ToolCallContent[] | null | undefined): ToolCallContent[] | null | undefined {
	if (!Array.isArray(content)) return content;
	return content.map(toV2ToolCallContent);
}

/**
 * Translate a v1-shaped `SessionNotification` into strict ACP v2 wire form.
 * Returns `undefined` for notifications that do not exist in ACP v2 (such as
 * `current_mode_update`, which is superseded by `config_option_update`).
 */
export function adaptSessionNotificationForV2(notification: SessionNotification): SessionNotification | undefined {
	const update = notification.update;
	let adapted: SessionUpdate;
	switch (update.sessionUpdate) {
		case "current_mode_update":
			return undefined;
		case "agent_message_chunk":
		case "agent_thought_chunk":
		case "user_message_chunk":
			adapted = {
				...update,
				messageId: update.messageId ?? crypto.randomUUID(),
			};
			break;
		case "tool_call": {
			const { sessionUpdate: _kind, ...rest } = update;
			adapted = {
				...rest,
				sessionUpdate: "tool_call_update",
				...(rest.content !== undefined ? { content: toV2ContentArray(rest.content) } : {}),
			};
			break;
		}
		case "tool_call_update":
			adapted = update.content !== undefined ? { ...update, content: toV2ContentArray(update.content) } : update;
			break;
		case "plan":
			adapted =
				update.entries.length === 0
					? { sessionUpdate: "plan_removed", planId: DEFAULT_PLAN_ID }
					: {
							sessionUpdate: "plan_update",
							plan: { type: "items", planId: DEFAULT_PLAN_ID, entries: update.entries },
						};
			break;
		case "available_commands_update":
			adapted = {
				...update,
				availableCommands: toV2AvailableCommands(update.availableCommands),
			};
			break;
		case "config_option_update":
			adapted = {
				...update,
				configOptions: toV2ConfigOptions(update.configOptions),
			};
			break;
		default:
			adapted = update;
			break;
	}
	return {
		...notification,
		update: adapted,
	};
}

/** Convert a v1 `RequestPermissionRequest` (`toolCall`) into v2 (`title` + `subject`). */
export function adaptPermissionRequestForV2(request: RequestPermissionRequest): RequestPermissionRequestV2 {
	const toolCall =
		request.toolCall.content !== undefined
			? { ...request.toolCall, content: toV2ContentArray(request.toolCall.content) }
			: request.toolCall;
	return {
		sessionId: request.sessionId,
		title: toolCall.title ?? "Permission required",
		subject: { type: "tool_call", toolCall },
		options: request.options,
		...(request._meta !== undefined ? { _meta: request._meta } : {}),
	};
}
