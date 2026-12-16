// Auto-name interactive pi sessions from their first user message.
//
// Rex's sidebar shows a terminal's title, and pi's title includes the session
// name only when one is set (`π - <name> - <cwd>` instead of `π - <cwd>`).
// Without a name every pi tab in a folder looks the same. This extension gives
// each new session a short name right away (a trimmed snippet of the first
// message), then refines it with the current model once a concise title is
// available. A name set with `--name`, `/name`, or an earlier run is never
// overwritten.

const HEURISTIC_MAX = 20;
const TITLE_MAX = 32;
const PROMPT_CLIP = 2000;

const SYSTEM_PROMPT = `You name coding-agent sessions for a terminal tab and session list.
Read the user's first message and reply with ONLY a short session title.
- Use the same language as the user's message.
- 2-6 words in English, or 4-14 characters in Chinese.
- Name the task or topic, not the medium ("chat", "question", "session").
- No quotes, no trailing punctuation, no emoji, no prefix like "Title:".`;

// Source text the user typed, captured before skill/template expansion.
const pendingPrompt = new Map();
// Sessions this process has already tried to name (by session file/id).
const attempted = new Set();
let activeKey = "";

export default function (pi) {
	const keyOf = (ctx) => {
		try {
			return ctx?.sessionManager?.getSessionFile?.() || ctx?.sessionManager?.getSessionId?.() || "";
		} catch {
			return "";
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		activeKey = keyOf(ctx);
	});

	pi.on("session_shutdown", async () => {
		activeKey = "";
	});

	pi.on("input", async (event, ctx) => {
		if (event?.source === "extension") return;
		if (pi.getSessionName()) return;
		const key = keyOf(ctx);
		if (key) pendingPrompt.set(key, String(event?.text || ""));
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const key = keyOf(ctx);
		const typed = key ? pendingPrompt.get(key) || "" : "";
		if (key) pendingPrompt.delete(key);
		if (event?.messageType !== "user") return;
		// Rex runs pi in a terminal (tui). Skip one-shot print/json runs and rpc
		// clients so scripts never get surprise model calls or session writes.
		if (ctx?.mode !== "tui") return;

		if (!key || attempted.has(key)) return;
		if (pi.getSessionName()) return;

		attempted.add(key);
		const source = (firstUserText(ctx) || typed || event?.prompt || "").trim();
		if (!source) return;

		const fallback = sanitizeTitle(source, HEURISTIC_MAX);
		if (fallback) pi.setSessionName(fallback);

		// Refine in the background with the session's current model.
		void refineTitle(ctx, key, source, fallback);
	});

	async function refineTitle(ctx, key, source, fallback) {
		try {
			const model = ctx?.model;
			const registry = ctx?.modelRegistry;
			if (!model || !registry || !registry.hasConfiguredAuth?.(model)) return;

			const timeout = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined;
			const message = {
				role: "user",
				content: [{ type: "text", text: `<user_message>\n${clip(source, PROMPT_CLIP)}\n</user_message>` }],
				timestamp: Date.now(),
			};
			const response = await registry
				.streamSimple(
					model,
					{ systemPrompt: SYSTEM_PROMPT, messages: [message] },
					{
						maxTokens: 400,
						temperature: 0.3,
						reasoning: "minimal",
						cacheRetention: "none",
						sessionId: randomId(),
						signal: timeout,
					},
				)
				.result();
			if (!response || response.stopReason === "error" || response.stopReason === "aborted") return;

			const raw = (response.content || [])
				.filter((part) => part && part.type === "text")
				.map((part) => part.text || "")
				.join("\n");
			const title = sanitizeTitle(raw, TITLE_MAX);
			if (!title) return;

			// Never write to a different session or over a name the user chose.
			if (!activeKey || activeKey !== key) return;
			const current = pi.getSessionName() ?? "";
			if (current !== fallback) return;
			if (title === fallback) return;
			pi.setSessionName(title);
		} catch {
			// Keep the fallback title; naming is best-effort.
		}
	}
}

function firstUserText(ctx) {
	try {
		const entries = ctx?.sessionManager?.getBranch?.() || [];
		for (const entry of entries) {
			if (entry?.type !== "message" || entry.message?.role !== "user") continue;
			const text = textOf(entry.message.content);
			if (text.trim()) return text;
		}
	} catch {
		// ignore
	}
	return "";
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function clip(text, max) {
	const chars = Array.from(String(text || ""));
	return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
}

function sanitizeTitle(raw, max) {
	let s = String(raw || "").replace(/\r/g, "");
	// First non-empty line only.
	const lines = s.split("\n").map((line) => line.trim()).filter(Boolean);
	s = lines[0] || "";
	if (!s) return "";

	// Drop common prefixes and decoration.
	s = s.replace(/^(?:session\s+name|title|会话名称|会话名|标题|名称)\s*[:：\-]\s*/i, "");
	s = s.replace(/^(?:[>*#•\-+]|\d+[.)])\s*/, "");
	// Unwrap markdown emphasis, links, and inline code.
	s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
	s = s.replace(/[*_`~]+/g, "");
	// Strip matching wrapping quotes/brackets.
	s = s.replace(/^["'`“”‘’「」『』《》〈〉]+/, "").replace(/["'`“”‘’「」『』《》〈〉]+$/, "");
	s = s.replace(/\s+/g, " ").trim();
	s = s.replace(/[。.;；,，:：!！?？]+$/g, "").trim();
	if (!s) return "";

	if (s.startsWith("/") && /\s/.test(s)) {
		// "/skill:foo ..." or "/plan ...": keep the words, not the command.
		const rest = s.replace(/^\/\S+\s*/, "").trim();
		if (rest) s = rest;
	}

	const chars = Array.from(s);
	if (chars.length <= max) return s;
	const cut = chars.slice(0, max);
	// Prefer a word boundary when trimming mostly-latin text.
	const joined = cut.join("");
	const lastSpace = joined.lastIndexOf(" ");
	if (lastSpace > Math.floor(max * 0.55) && /[A-Za-z0-9]/.test(joined.slice(lastSpace + 1))) {
		return joined.slice(0, lastSpace).replace(/[\s\p{P}]+$/u, "").trim();
	}
	return joined.replace(/[\s\p{P}]+$/u, "").trim();
}

function randomId() {
	try {
		if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
	} catch {
		// fall through
	}
	return `title-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
