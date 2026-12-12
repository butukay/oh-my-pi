import { describe, expect, it } from "bun:test";
import type { Shell } from "@oh-my-pi/pi-natives";
import { missingNativeExportMessage, nativeAddonStatus } from "@oh-my-pi/pi-natives/loader-state";
import { AsyncJobManager } from "../src/async/job-manager";
import { hasShellJobTransport, ShellJobController, type ShellJobLaunch } from "../src/exec/shell-job-controller";

describe("ShellJobController transport", () => {
	it("throws an actionable native-addon diagnostic when Shell.onJobEvent is missing", async () => {
		const manager = new AsyncJobManager({ backgroundLifecycle: "externalHost" });
		try {
			const controller = new ShellJobController(manager);
			const staleShell = {} as unknown as Shell;
			const launch: ShellJobLaunch = {
				manager,
				ownerId: "Main",
				sessionId: "test-session",
				toolCallId: "call-1",
				cwd: process.cwd(),
				startedAt: Date.now(),
				timeout: { kind: "omitted" },
				strictScope: false,
				lifecycle: "externalHost",
			};

			let caught: unknown;
			try {
				controller.admit(staleShell, launch);
			} catch (err) {
				caught = err;
			}

			expect(caught).toBeInstanceOf(Error);
			expect(caught).not.toBeInstanceOf(TypeError);
			const expected = missingNativeExportMessage("Shell.onJobEvent", nativeAddonStatus());
			expect((caught as Error).message).toBe(expected);
			expect((caught as Error).message).toContain("Shell.onJobEvent");
			expect((caught as Error).message).toContain("bun run build:native");
			expect(hasShellJobTransport(staleShell)).toBe(false);
		} finally {
			await manager.dispose();
		}
	});
});
