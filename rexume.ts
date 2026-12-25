// Written by `rexume install` and kept current by the rexume daemon; `rexume uninstall` removes it.
import { execFile } from "node:child_process";
import { appendFileSync, type FSWatcher, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const state = join(homedir(), ".local/state/rexume");

// Where rexume (`pi::inbox`) leaves each conversation's messages.
const inboxRoot = join(state, "inbox");

// Where the task's owner asks to cancel a turn (`Runtime::control_dir`).
const controlRoot = join(state, "pi", "control");

// Pi retries a failed request, or compacts and goes on, after it recorded the error, and only
// `agent_settled` says that nothing follows. These entries tell `pi::Parser` which errors to wait on.
const unsettled = "rexume-unsettled";
const settled = "rexume-settled";

// Pi has had `agent_settled` since 0.80.4; on an older one a marked error would never end its turn.
const canSettle = import("@earendil-works/pi-coding-agent").then(
  ({ VERSION }) => VERSION.localeCompare("0.80.4", undefined, { numeric: true }) >= 0,
  () => false,
);

// The entry that opened the turn the session is in, by which `pi::Parser` names it: the last user or
// Rexume message, unless an answer after it ended the turn.
function openTurn({ sessionManager }: ExtensionContext): string | undefined {
  const branch = sessionManager.getBranch();
  let ended = false;
  for (const [i, entry] of [...branch.entries()].reverse()) {
    if (entry.type === "custom" && entry.customType === settled) ended = true;
    if (entry.type === "custom_message" && entry.customType === "rexume") return entry.id;
    if (entry.type !== "message") continue;
    if (entry.message.role === "user") return entry.id;
    if (entry.message.role !== "assistant") continue;
    if (["stop", "aborted"].includes(entry.message.stopReason)) return undefined;
    const before = branch[i - 1];
    if (entry.message.stopReason === "error" && (ended || before?.type !== "custom" || before.customType !== unsettled)) return undefined;
  }
}

// `pi::killed_at` reads the signals' ends here. An entry in Pi's session file would become the
// branch Pi opens the session on next, even from a process that only had it open, and would move the
// file's modification time, by which `pi --continue` picks a session. The markers above risk
// neither: only the process running a turn writes them, inside that turn, beside the entries Pi
// itself appends. Pi takes the ID of a session file it opens from the file, so it may hold a `/`.
const exitsOf = (id: string) => join(state, "pi", `${id.replaceAll("/", "_")}.jsonl`);

function recordLength(file: string | undefined): number | undefined {
  if (file === undefined) return 0;
  try {
    return statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    return undefined;
  }
}

// Pi ends on SIGTERM and SIGHUP as on `/quit` and tells extensions of a quit either way, so the
// extension notes the signal and records it: a shutdown or logout ends Pi before the Rex server stops.
const signals = ["SIGTERM", "SIGHUP"] as const;

// Pi heads a custom message with its type, `[rexume]`, so the chat leaves out the token that opens
// each message; the session file and the model keep it.
const leadingToken = /^\[rexume [^\]\s]+\] /;

export default function (pi: ExtensionAPI) {
  pi.registerMarkdownTransformer((markdown) => markdown.replace(leadingToken, ""), { messageTypes: ["custom"] });
  // Outside a Rex pane nothing reports the session, so no task or restore would read what follows.
  if (!process.env.REX_BLOCK) return;
  let watcher: FSWatcher | undefined;
  let signalled: NodeJS.Signals | undefined;
  let unwatchControls: (() => void) | undefined;
  let cancelling: Done | undefined;
  // Rexume's messages that Pi has yet to start. A person's are not counted.
  const queued = new Set<string>();
  // This process marked an error of the running turn and has yet to say that it settled.
  let marked = false;
  // The pane's terminal went away, which Pi may notice before the hangup that comes with it, and
  // then ends as on `/quit` with no signal to note.
  let terminalLost = false;
  const noteLost = () => {
    terminalLost = true;
  };

  const watchControl = (ctx: ExtensionContext) => {
    unwatchControls?.();
    unwatchControls = undefined;
    cancelling = undefined;
    if (ctx.mode !== "tui") return;
    const dir = join(controlRoot, ctx.sessionManager.getSessionId().replaceAll("/", "_"));
    unwatchControls = watchControls(
      dir,
      (intent, atStart) => {
        // Pi takes only cancels: it shows dialogs of other extensions, none of which reports them.
        if (intent.kind !== "cancel") return;
        if (ctx.isIdle() || openTurn(ctx) !== intent.ref) {
          return refuseControl(dir, intent, atStart ? "turn_cut_off" : "not_running");
        }
        // Pi's abort drops the messages it holds queued.
        if (queued.size > 0) return refuseControl(dir, intent, "queued_prompt");
        cancelling = claimControl(dir, intent.op, "owner");
        if (cancelling) ctx.abort();
      },
      (message) => ctx.hasUI && ctx.ui.notify(`rexume ${message}`, "warning"),
    );
  };

  pi.on("agent_end", ({ messages }) => {
    const answer = messages.findLast((m) => m.role === "assistant");
    const done = cancelling;
    cancelling = undefined;
    done?.(!answer || ["aborted", "error"].includes(answer.stopReason) ? "cancelled" : "completed");
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "custom" && message.customType === "rexume") queued.delete(String(message.content));
  });
  // Pi tells extensions of a message before it records it, so the marker lands before the error.
  pi.on("message_end", async ({ message }, ctx) => {
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") marked = false;
    // Only a pane's TUI has turns Rexume reads from the session file.
    else if (ctx.mode === "tui" && (await canSettle)) {
      pi.appendEntry(unsettled);
      marked = true;
    }
  });
  pi.on("agent_settled", ({ aborted }) => {
    // Nothing Pi still holds runs after it settled.
    queued.clear();
    // An abort by the pane's end leaves the turn open, so that a restore goes on with it.
    if (marked && !signalled && !terminalLost) pi.appendEntry(settled, { aborted });
    marked = false;
    // A cancel that stopped the backoff before a retry is followed by no `agent_end`.
    const done = cancelling;
    cancelling = undefined;
    done?.("cancelled");
  });
  // Pi's own handlers, registered before any session starts, end Pi; this one only notes the signal.
  const note = (signal: NodeJS.Signals) => {
    signalled = signal;
  };

  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    // `rexume report` records the session only when the program above it is the pane's foreground
    // program, so it runs as Pi's child.
    const report = execFile("rexume", ["report", "pi"], { timeout: 5000 }, (error) => {
      if (error && ctx.hasUI) ctx.ui.notify(`rexume could not record this session: ${error.message}`, "warning");
    });
    // An unhandled stream error, as when the report ends without reading its input, would end Pi;
    // the exit status above is the outcome.
    report.stdin?.on("error", () => {});
    const file = ctx.sessionManager.getSessionFile();
    report.stdin?.end(
      JSON.stringify({
        session_id: id,
        session_file: file,
        // Measured before Pi sends a prompt, since the report runs while the session goes on;
        // `undefined` leaves the measurement, and its error, to the report.
        session_file_size: recordLength(file),
        mode: ctx.mode,
        // Pi replaces its process title, which on macOS leaves the kernel none of these.
        argv: process.argv.slice(2),
        provider: ctx.model?.provider,
        model: ctx.model?.id,
        thinking: ctx.thinkingLevel,
        controls: ctx.mode === "tui" ? ["cancel"] : undefined,
      }),
    );

    watcher?.close();
    watcher = undefined;
    watchControl(ctx);
    for (const signal of signals) process.off(signal, note);
    for (const stream of [process.stdin, process.stdout]) stream.off("error", noteLost);
    if (ctx.mode === "tui") {
      for (const signal of signals) process.on(signal, note);
      // Ahead of Pi's own listener, which can end the session within the event. Its handling stays.
      for (const stream of [process.stdin, process.stdout]) stream.prependListener("error", noteLost);
    }
    if (ctx.mode !== "tui") return;
    const inbox = join(inboxRoot, id.replaceAll("/", "_"));
    watcher = deliverInbox(
      inbox,
      queued,
      (text) => pi.sendMessage({ customType: "rexume", content: text, display: true }, { triggerTurn: true, deliverAs: "followUp" }),
      (message) => ctx.hasUI && ctx.ui.notify(`rexume ${message}`, "warning"),
    );
  });

  pi.on("session_shutdown", (event, ctx) => {
    watcher?.close();
    watcher = undefined;
    unwatchControls?.();
    unwatchControls = undefined;
    for (const signal of signals) process.off(signal, note);
    // One write per line to a file opened for appending, so rexume reads each line whole or not yet.
    // Another Pi may have the same session open, so the line names this process.
    // A terminal gone before its hangup arrived is that hangup.
    const signal = signalled ?? (terminalLost ? "SIGHUP" : undefined);
    if (event.reason === "quit" && signal) {
      const line = { pid: process.pid, signal, at: Date.now() };
      appendFileSync(exitsOf(ctx.sessionManager.getSessionId()), `${JSON.stringify(line)}\n`);
    }
  });
}
// What follows is `src/runtime/inbox.ts`, which the Pi and omp extensions end with. rexume writes
// each message to a conversation's inbox as `<id>.json`, and reads `<id>.accepted` as the receipt
// that the agent holds it.
import * as inboxFs from "node:fs";
import * as inboxPath from "node:path";

// Hands the inbox's messages to `send`, now and at each change, each in `queued` from before that
// until the caller takes it out. Undefined when the inbox cannot be watched, after `warn` said so.
function deliverInbox(inbox: string, queued: Set<string>, send: (text: string) => void, warn: (problem: string) => void): inboxFs.FSWatcher | undefined {
  const drain = () => {
    let names: string[];
    try {
      names = inboxFs.readdirSync(inbox);
    } catch {
      return;
    }
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const pending = inboxPath.join(inbox, name);
      const accepted = pending.replace(/\.json$/, ".accepted");
      try {
        const { text } = JSON.parse(inboxFs.readFileSync(pending, "utf8"));
        // Claiming the file before sending keeps a message from reaching the agent twice; a
        // message it refused goes back for the next change.
        inboxFs.renameSync(pending, accepted);
        queued.add(text);
        try {
          send(text);
        } catch (error) {
          queued.delete(text);
          inboxFs.renameSync(accepted, pending);
          throw error;
        }
      } catch (error) {
        warn(`could not deliver message ${name}: ${error}`);
      }
    }
  };
  let watcher: inboxFs.FSWatcher;
  try {
    inboxFs.mkdirSync(inbox, { recursive: true, mode: 0o700 });
    // An `error` event nothing handles would end the process.
    watcher = inboxFs.watch(inbox, drain).on("error", (error) => warn(`stopped watching its inbox for messages: ${error}`));
  } catch (error) {
    warn(`cannot watch its inbox for messages: ${error}`);
    return undefined;
  }
  drain();
  return watcher;
}

// What follows is `src/runtime/control.ts`, which every extension and plugin that takes controls ends
// with: the integration's side of a conversation's control directory (`src/runtime/control.rs`).
import * as controlFs from "node:fs";
import * as controlPath from "node:path";

/** An operation the task's owner asked for that nothing has claimed. */
type Intent = { op: string; kind: "answer" | "cancel"; ref: string; option?: string };

/** Writes how the claimed operation ended. */
type Done = (outcome: "selected" | "cancelled" | "completed" | "closed", reason?: string) => void;

// Gives the name to a whole, synced file, or returns false when another writer has it.
function publishControl(dir: string, name: string, content: object): boolean {
  const synced = (path: string, flags: string, data?: string) => {
    const file = controlFs.openSync(path, flags, 0o600);
    try {
      if (data !== undefined) controlFs.writeFileSync(file, data);
      controlFs.fsyncSync(file);
    } finally {
      controlFs.closeSync(file);
    }
  };
  controlFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = controlPath.join(dir, `.${process.pid}.${name}`);
  synced(temporary, "w", JSON.stringify(content));
  try {
    controlFs.linkSync(temporary, controlPath.join(dir, name));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    controlFs.unlinkSync(temporary);
    synced(dir, "r");
  }
}

// Undefined when another claim was first: the caller then sends nothing and writes nothing. `option`
// is the one the intent names for the owner, and the one the person chose for the pane.
function claimControl(dir: string, op: string, source: "owner" | "pane" | "cancel" | "agent", option?: string): Done | undefined {
  if (!publishControl(dir, `${op}.claim`, { source, option, pid: process.pid, at: Date.now() })) return undefined;
  return (outcome, reason) => {
    publishControl(dir, `${op}.done`, { outcome, reason });
  };
}

// Settles an operation there is nothing to do about.
function refuseControl(dir: string, intent: Intent, reason: string): void {
  claimControl(dir, intent.op, "owner", intent.option)?.("closed", reason);
}

// Calls `handle` for each unclaimed intent, now and on each change to the directory, until the
// returned function is called. `handle` claims the intent or leaves it for a later change. `atStart`
// marks the intents that were there before this watch.
function watchControls(dir: string, handle: (intent: Intent, atStart: boolean) => void, warn: (message: string) => void): () => void {
  const scan = (atStart: boolean) => {
    try {
      const names = controlFs.readdirSync(dir);
      for (const name of names) {
        const [, op, kind, ref] = name.match(/^((answer|cancel)-([^.].*))\.intent$/) ?? [];
        if (!op || names.includes(`${op}.claim`)) continue;
        const { option } = JSON.parse(controlFs.readFileSync(controlPath.join(dir, name), "utf8"));
        handle({ op, kind: kind as Intent["kind"], ref, option }, atStart);
      }
    } catch (error) {
      warn(`could not act on a control: ${error}`);
    }
  };
  try {
    controlFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // An `error` event nothing handles would end the process.
    const watcher = controlFs
      .watch(dir, () => scan(false))
      .on("error", (error) => warn(`stopped watching its control directory: ${error}`));
    scan(true);
    return () => watcher.close();
  } catch (error) {
    warn(`cannot watch its control directory: ${error}`);
    return () => {};
  }
}

// At most `bytes` bytes of `text`, cut at a character boundary.
function bounded(text: string, bytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length <= bytes) return text;
  return new TextDecoder().decode(encoded.subarray(0, bytes), { stream: true });
}

// The record line's keys for a permission request, within the bounds `src/store/schema.sql` gives at
// `blocked_episode.input_request`. Option IDs are the integration's own and short.
function permissionRequest(request: {
  id: string;
  title: string;
  preview: string;
  answerable?: boolean;
  options: { id: string; name: string; kind: string }[];
}): object {
  const preview = bounded(request.preview, 4096);
  return {
    type: "permission",
    id: request.id,
    title: bounded(request.title, 256),
    input_preview: preview,
    truncated: preview === request.preview ? undefined : true,
    answerable: request.answerable === false ? false : undefined,
    options: request.options.map((option) => ({ ...option, name: bounded(option.name, 128) })),
  };
}
