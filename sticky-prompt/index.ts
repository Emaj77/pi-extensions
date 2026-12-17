// Adapted from @steveimm/pi-better-ui 0.1.0 (sticky.ts). See LICENSE.
import { UserMessageComponent, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { isViewportTUI, stripTerminalSequences, truncateToWidth, visibleWidth, VStack, type Component, type ScrollView, type TUI } from "@earendil-works/pi-tui";

// Pi 1.10 Container caches rendered lines per child. Only inspect the
// last user message above the viewport, even in very long sessions.
type Layout = { children: readonly Component[]; parts: readonly (readonly string[])[] };
type Prompt = { lines: readonly string[]; start: number };
function promptAbove(document: Component, top: number): Prompt | undefined {
	let candidate: Prompt | undefined;
	function visit(component: Component, start: number) {
		const layout = (component as Component & { childLines?: Layout }).childLines;
		if (!layout?.parts || !Array.isArray(layout.children)) return;
		for (let i = 0; i < layout.children.length && start <= top; i++) {
			const child = layout.children[i]!;
			const lines = layout.parts[i]!;
			if (child instanceof UserMessageComponent) {
				candidate = start + lines.length <= top ? { lines, start } : undefined;
			} else if (lines.length) visit(child, start);
			start += lines.length;
		}
	}
	visit(document, 0);
	return candidate;
}

// Only cache offsets within a message. Its absolute position can change
// when earlier messages wrap or expand, even if these lines are unchanged.
const previews = new WeakMap<readonly string[], { text: string; offset: number }>();
function promptPreview(lines: readonly string[]) {
	const cached = previews.get(lines);
	if (cached) return cached;
	let text = "";
	let offset = 0;
	for (const line of lines) {
		const part = stripTerminalSequences(line).trim();
		if (!text && !part) {
			offset++;
			continue;
		}
		text += " " + part;
		if (text.length >= 512) break;
	}
	const preview = {
		text: text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim() || "[附件]",
		offset: text ? offset : 0,
	};
	previews.set(lines, preview);
	return preview;
}

function layoutRoot(tui: TUI): Component | undefined {
	if (!isViewportTUI(tui)) return;
	const root = (tui as TUI & { layoutRoot?: Component }).layoutRoot;
	return root && typeof root === "object" && "render" in root && typeof root.render === "function" ? root as Component : undefined;
}

function findTranscript(component: Component): ScrollView | undefined {
	if ("primary" in component && component.primary === true
		&& "scrollTop" in component && typeof component.scrollTop === "number"
		&& "getContentWidth" in component && typeof component.getContentWidth === "function"
		&& "updateLayout" in component && typeof component.updateLayout === "function") return component as ScrollView;
	if (!("children" in component) || !Array.isArray(component.children)) return;
	for (const child of component.children as Component[]) {
		const scroll = findTranscript(child);
		if (scroll) return scroll;
	}
}

export function attachStickyPrompt(tui: TUI, originalRoot: Component, scroll: ScrollView, theme: () => Theme) {
	const document = scroll.children[0];
	if (!document) throw new Error("Pi's transcript viewport has no document.");
	const originalRender = document.render;
	const originalLayout = scroll.updateLayout;
	let prefetched: { width: number; lines: readonly string[] } | undefined;
	let disposed = false;
	let promptRow: number | undefined;

	function browsing() {
		return !scroll.isFollowingEnd && scroll.scrollTop > 0 && tui.terminal.rows >= 6;
	}

	const header: Component = {
		render(columns) {
			promptRow = undefined;
			prefetched = undefined;
			if (disposed || !browsing() || columns < 16 || scroll.viewportHeight < 3) return [];
			const contentWidth = scroll.getContentWidth(columns);
			const lines = originalRender.call(document, contentWidth);
			prefetched = { width: contentWidth, lines };
			const shown = promptAbove(document, scroll.scrollTop);
			if (shown === undefined) return [];
			const preview = promptPreview(shown.lines);
			promptRow = shown.start + preview.offset;
			const text = truncateToWidth(` › ${preview.text}`, columns, "…");
			return [theme().bg("userMessageBg", theme().fg("userMessageText", text + " ".repeat(Math.max(0, columns - visibleWidth(text)))))];
		},
		handleMouse(event) {
			// Pi emits click only after release without a drag. Leave selection,
			// wheel scrolling, and keyboard focus to the terminal UI.
			if (event.type !== "click" || event.button !== "left") return;
			if (disposed || promptRow === undefined || !browsing()) return;
			scroll.scrollTo(promptRow);
			tui.requestRender();
			return { handled: true };
		},
		invalidate() { prefetched = undefined; },
	};
	const renderDocument = (columns: number) => {
		if (prefetched?.width !== columns) return originalRender.call(document, columns);
		const lines = prefetched.lines;
		prefetched = undefined;
		return lines;
	};
	const updateLayout: ScrollView["updateLayout"] = (contentHeight, viewportHeight, requestRender) => {
		const oldTop = scroll.scrollTop;
		const wasBrowsing = browsing();
		// Pi reuses component output for scroll-only frames. Invalidate it
		// only when the pinned question changes.
		const current = wasBrowsing ? promptAbove(document, oldTop) : undefined;
		originalLayout.call(scroll, contentHeight, viewportHeight, () => {
			const next = !disposed && browsing() ? promptAbove(document, scroll.scrollTop) : undefined;
			if (!disposed && (current?.start !== next?.start || current?.lines !== next?.lines)) tui.requestRender();
			else requestRender();
		});
		if (!disposed && (wasBrowsing !== browsing() || (browsing() && oldTop !== scroll.scrollTop))) tui.requestRender();
	};
	const root = new VStack([
		{ component: header, basis: "auto", grow: 0, shrink: 0, maxSize: 1 },
		{ component: originalRoot, basis: 0, grow: 1, shrink: 1, minSize: 1 },
	]);
	document.render = renderDocument;
	scroll.updateLayout = updateLayout;
	if (isViewportTUI(tui)) tui.setLayoutRoot(root);
	return {
		root,
		dispose() {
			if (disposed) return;
			disposed = true;
			prefetched = undefined;
			if (document.render === renderDocument) document.render = originalRender;
			if (scroll.updateLayout === updateLayout) scroll.updateLayout = originalLayout;
			if (isViewportTUI(tui) && layoutRoot(tui) === root) tui.setLayoutRoot(originalRoot);
		},
	};
}

export default function registerStickyPrompt(pi: ExtensionAPI): void {
	let cleanup: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget("sticky-prompt/viewport", (tui) => {
			let attached: ReturnType<typeof attachStickyPrompt> | undefined;
			const dispose = () => { attached?.dispose(); attached = undefined; };
			cleanup = dispose;
			return {
				render() {
					const root = layoutRoot(tui);
					if (root !== attached?.root) {
						dispose();
						if (root) {
							const scroll = findTranscript(root);
							if (scroll) attached = attachStickyPrompt(tui, root, scroll, () => ctx.ui.theme);
						}
					}
					return [];
				},
				invalidate() {},
				dispose,
			};
		}, { placement: "belowEditor" });
	});
	pi.on("session_shutdown", (_event, ctx) => {
		cleanup?.();
		cleanup = undefined;
		if (ctx.mode === "tui") ctx.ui.setWidget("sticky-prompt/viewport", undefined);
	});
}
