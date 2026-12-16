// Adapted from @steveimm/pi-better-ui 0.1.0 (sticky.ts). See LICENSE.
import { UserMessageComponent, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { isViewportTUI, stripTerminalSequences, truncateToWidth, visibleWidth, VStack, type Component, type ScrollView, type TUI } from "@earendil-works/pi-tui";

// Pi 1.10 Container caches rendered lines per child. Only inspect the
// last user message above the viewport, even in very long sessions.
type Layout = { children: Component[]; parts: string[][] };
const previews = new WeakMap<string[], string>();
function promptAbove(document: Component, top: number): string | undefined {
	let candidate: string[] | undefined;
	function visit(component: Component, start: number) {
		const layout = (component as Component & { childLines?: Layout }).childLines;
		if (!layout?.parts || !Array.isArray(layout.children)) return;
		for (let i = 0; i < layout.children.length && start <= top; i++) {
			const child = layout.children[i]!;
			const lines = layout.parts[i]!;
			if (child instanceof UserMessageComponent) {
				candidate = start + lines.length <= top ? lines : undefined;
			} else if (lines.length) visit(child, start);
			start += lines.length;
		}
	}
	visit(document, 0);
	if (!candidate) return;
	const cached = previews.get(candidate);
	if (cached) return cached;
	let text = "";
	for (const line of candidate) {
		text += " " + stripTerminalSequences(line).trim();
		if (text.length >= 512) break;
	}
	const preview = text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim() || "[附件]";
	previews.set(candidate, preview);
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
	let prefetched: { width: number; lines: string[] } | undefined;
	let disposed = false;

	function browsing() {
		return !scroll.isFollowingEnd && scroll.scrollTop > 0 && tui.terminal.rows >= 6;
	}

	const header: Component = {
		render(columns) {
			prefetched = undefined;
			if (disposed || !browsing() || columns < 16 || scroll.viewportHeight < 3) return [];
			const contentWidth = scroll.getContentWidth(columns);
			const lines = originalRender.call(document, contentWidth);
			prefetched = { width: contentWidth, lines };
			const shown = promptAbove(document, scroll.scrollTop);
			if (shown === undefined) return [];
			const text = truncateToWidth(` › ${shown}`, columns, "…");
			return [theme().bg("userMessageBg", theme().fg("userMessageText", text + " ".repeat(Math.max(0, columns - visibleWidth(text)))))];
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
			if (!disposed && current !== next) tui.requestRender();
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
