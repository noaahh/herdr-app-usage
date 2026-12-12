# herdr-app-usage

A small, lean subscription usage mod for the [Herdr](https://herdr.dev) desktop app, inspired by [herdr-agent-usage](https://github.com/levi-qiao/herdr-agent-usage).

Shows **Claude**, **Antigravity**, and **Codex** quota headroom in a compact sidebar bar and an in-context popover (`Left` / `Used` toggle, reset countdowns, native light/dark theme).

<img src="screenshot.png" alt="herdr-app-usage popover and sidebar bar" width="360">

## Install

```sh
git clone https://github.com/noaahh/herdr-app-usage
cd herdr-app-usage
./install.sh
```

Or copy `mods/usage/` into `~/.config/herdr-app/mods/usage/` and either:
- Open it from the command palette (`⌘K` → **Subscription Usage**), or
- Add a 30px `sidebar-usage` block above `sidebar-footer` in a cloned personal layout:

```json
{
  "id": "sidebar-usage",
  "type": "block",
  "content": { "mod": "usage", "props": { "part": "bar" } },
  "size": { "px": 30 }
}
```

## How it fetches data

Uses Python 3 stdlib only (`collect.py`), running all providers in parallel:
- **Claude**: OAuth usage endpoint via macOS Keychain (`Claude Code-credentials`) or `~/.claude/.credentials.json`
- **Antigravity**: `agy usage --json`
- **Codex**: `chatgpt.com/backend-api/wham/usage` via `~/.codex/auth.json` (with `codex app-server` fallback)

### Refresh behavior (no API spam)
- Refreshes ~5s after a working agent finishes a turn (90s cooldown)
- 10-minute fallback poll while the Herdr window is visible (pauses when hidden)
- Opening the popover reuses cached data if under 3 minutes old
- Manual refresh (`r` or refresh button) has a 15s cooldown; errors/429s back off for 5 minutes while keeping the last good reading

## License

MIT
