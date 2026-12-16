// ClaudeBrain quick reference for Pi sessions.
// Injects the same preference/project quick-ref that Claude Code's SessionStart
// hook prints, as a normal prompt section so Pi keeps the cache-friendly diff.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Ctx = { cwd?: string; sessionManager?: { getSessionId?: () => string } };

export default function (pi: any) {
	let cachedKey = "";
	let cachedText = "";

	pi.on("session_start", async () => {
		cachedKey = "";
		cachedText = "";
	});
	pi.on("session_switch", async () => {
		cachedKey = "";
		cachedText = "";
	});

	pi.on("before_agent_start", async (event: any, ctx: Ctx) => {
		try {
			const vault = process.env.CLAUDE_BRAIN_VAULT || join(homedir(), "Documents", "ClaudeBrain");
			const hook = join(vault, "system", "scripts", "session_hook.mjs");
			if (!existsSync(hook)) return;
			const cwd = ctx?.cwd || process.cwd();
			const sid = (() => { try { return ctx?.sessionManager?.getSessionId?.() || ""; } catch { return ""; } })();
			const key = `${sid}:${cwd}`;
			if (key !== cachedKey) {
				const r = spawnSync(process.execPath, [hook], {
					input: JSON.stringify({ cwd }),
					encoding: "utf8",
					timeout: 5000,
					windowsHide: true,
				});
				cachedKey = key;
				cachedText = r.status === 0 ? String(r.stdout || "").trim() : "";
			}
			if (!cachedText) return;
			const sections = event?.systemPromptOptions?.sections;
			if (sections && typeof sections === "object") {
				sections.claude_brain = cachedText;
			}
		} catch {
			// never block a session
		}
	});
}
