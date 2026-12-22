# pi extensions

My extensions for [pi](https://pi.dev), the coding agent harness. Each folder or `.ts` file here can be dropped into `~/.pi/agent/extensions/` and is auto-discovered by pi.

## Extensions

### `session-title.ts`

Automatically names each new interactive session from its first user message. A trimmed snippet appears immediately, then the session's current model refines it into a short title. The name is stored in the session file, so it shows in pi's `/resume` selector and in the terminal title (`π - <name> - <cwd>`), which is what Rex's sidebar displays.

Names set with `--name` or `/name` are never overwritten.

### `sticky-prompt/`

Pins the last user message above the viewport while scrolling back through a long transcript. In fullscreen mode, click the pinned row to jump to the first line of the original message. Adapted from `@steveimm/pi-better-ui` 0.1.0 (MIT, see `LICENSE`).

## Packages

Installed with `pi install`, managed under `~/.pi/agent/npm`:

- `pi-subagents` — subagent delegation and workflows
- `pi-tps-stats` — TPS / TTFT / cache stats in the status bar
- `pi-web-access` — web search, URL/PDF/repo/video fetching

```sh
xargs -n1 pi install < packages.txt
```

## Install

Copy or symlink an extension into `~/.pi/agent/extensions/`, then start pi or run `/reload`. Extensions in that folder are discovered automatically.

## Sync

This repository mirrors my `~/.pi/agent/extensions` folder. Changes are committed and pushed automatically.
