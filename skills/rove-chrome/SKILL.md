---
name: rove-chrome
description: Use for every web operation in the user's real Chrome — open a page, preview a local dev server, screenshot, run JS, read page text, click, fill — through the `rove-chrome` shell command. It runs on whatever machine Bash runs on, so in a remote workspace, SSH or container session it drives that machine's browser and its localhost.
---

# rove-chrome

`rove-chrome` is a one-shot CLI over the bridge that the Chrome extension starts on
this machine (`127.0.0.1:12306`). Each command opens a session, makes one call and
closes it. Nothing stays running on your side, and it goes through Bash, so it works
wherever your Bash runs (including Git Bash on Windows).

## Commands

```bash
rove-chrome tools                 # list tool names
rove-chrome help navigate         # input schema of one tool ("chrome_" prefix optional)
rove-chrome <tool> key=value ...  # call; values parse as JSON when they can (5, true, [..])
rove-chrome <tool> '{"k":"v"}'    # or one JSON object; "-" reads it from stdin
```

Options go before the tool name: `--workspace <name>` (tab group; or `MCP_WORKSPACE`),
`--timeout <sec>` (default 300), `--out <dir>` (where image results are written),
`--url` (or `ROVE_CHROME_URL`).

## Workflow

1. `rove-chrome --workspace <you> navigate url=http://localhost:8918`. It opens a background
   tab in your own tab group and prints JSON with its `tabId`.
2. Pass that `tabId` to every following call. Without it the call goes to your
   workspace's most recent tab; with none yet it fails rather than touch the tab the
   user is looking at. Work in a user's tab only when they hand you its `tabId`.
   - `rove-chrome read_page tabId=N` / `get_page_text tabId=N`
   - `rove-chrome javascript tabId=N code='return document.title'`
   - `rove-chrome screenshot tabId=N fullPage=false`: prints JSON with `fullPath`, the
     PNG on this machine (in Downloads). From a remote session, read that file back
     with Bash.
   - `click_element`, `fill_or_select`, `keyboard`, `wait`: see `rove-chrome help <tool>`.
3. Several known steps: one `batch` call instead of one call each (and instead of
   `step`). Steps without `tabId` follow the previous step's tab; it stops at the first
   failure.
   ```bash
   rove-chrome --workspace <you> batch - <<'EOF'
   {"steps":[{"tool":"navigate","args":{"url":"http://localhost:8918"}},
             {"tool":"click_element","args":{"selector":"button.new"}},
             {"tool":"screenshot","args":{"fullPage":false}}]}
   EOF
   ```
4. When you are done: `rove-chrome --workspace <you> workspace action=cleanup` closes your group.

Use the same `--workspace` name for the whole task. Otherwise your tabs share the
default `cli` group with other agents.

## When it fails

- `Cannot reach the Chrome bridge`: Chrome is not open on this machine, or the
  extension is not connected. Tell the user; don't fall back to another machine's browser.
- `command not found`: the bridge package is missing or too old on this machine. It ships
  with `@ethanwilkins/mcp-chrome-bridge-2026` (`npm i -g @ethanwilkins/mcp-chrome-bridge-2026`).
- Heavy pages (large WebGL): raise `--timeout` and pass `fullPage=false` to screenshots.
