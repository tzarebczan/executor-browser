# Architecture

| Piece                        | Role                                                                                                                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Extension (MV3)**          | Single-screen side panel: discovery, OAuth device flow or API key auth, scoped tab and Developer tools (CDP) controls, activity log, and inline settings                                                          |
| **Home**                     | Browser pairing by extension ID, a per-pair key and an agent level set by the owner. Actions arrive by authenticated long polling.                                                                                |
| **Executor browser channel** | Session, job dispatch, and result relay on Local, Self-Host, or Executor Cloud (Durable Objects). Agents call `POST /api/browser-bridge/mcp` with optional bare `connection` (`tools.browser.user.<connection>`). |

## Connect & Transport

For Home, enter the address and pairing key. The extension uses the same session and polling paths as Executor. Home pairs the extension ID separately from the browser connection name. See [How the browser connects](BRIDGE-MODES.md).

1. Find probes `http://127.0.0.1:4312`, expands a bare tailnet hostname, or accepts a full HTTPS URL (including `https://app.executor.sh` or `https://api.executor.sh`, resolving Cloud API origins via `/.well-known/executor`). A saved address that is only offline is left alone.
2. When offered, **Connect to Tank** runs RFC 8628 OAuth Device Authorization in a browser tab with rotating refresh tokens. Alternatively, API keys are checked with `GET {base}/api/browser-bridge/sessions` (Bearer), which lists sessions without opening one.
3. On connect, the extension opens `POST /api/browser-bridge/session`, which returns `sessionId`, `protectedOrigins`, and (on Executor Cloud) a short-lived single-use `wsTicket` + `wsPath` + `wsMaxAgeMs`.
4. **Transport:**
   - **WebSocket push (Executor Cloud):** connects to `GET .../session/:id/ws` with `wsTicket`, sends lightweight 20s `"ping"` keepalives (handled at the edge without waking hibernated Durable Objects), detects silent drops after 65s, isolates terminal close codes (`4100` dashboard disconnect, `4003` credential revoked) from the job queue, and rotates sockets cleanly before `wsMaxAgeMs`.
   - **Long polling** (Home, Local, Self-Host or WebSocket fallback) uses `GET .../session/:id/jobs` and posts results to `POST .../session/:id/result` (with `413` oversized-result handling via `x-executor-job-id`).
5. By default each browser requests a `browser-os` connection name (for example `chrome-linux` or `brave-mac`, falling back to `desktop`), and users can rename it inline from the side panel. Agents pass that bare name as `connection`.

No local Node companion and no `chrome.runtime.connectNative` host. The panel does not preview pages or list all tabs.

## Developer tools (CDP)

`cdpMode` is `off`, `session` (a timed window, 30 minutes by default), or `always`. An older install that only stored `advancedMode: true` is read as `session`. When Developer tools are enabled:

- Foreground `click`, `dblclick`, `hover`, and `press` dispatch trusted CDP input (`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`) with line-rect hit-testing and obscured-element detection.
- `evaluate`, `click`, `dblclick`, `press`, and `type({ submit: true })` race `Page.javascriptDialogOpening` so synchronous modal dialogs return immediately instead of stalling the session.
- `console.list`, `network.list`, `dialog.handle`, `pdf`, `viewport.set`, and `screenshot({ fullPage: true })` attach on demand within the configured tab and origin scope.

## Controllable tabs

By default, automation stays in the **tab group created and owned by the extension** (default title "Tank"; one named "Executor" by an earlier version keeps its name). Agents can open tabs directly into the group, or users can add/remove the current tab from the side panel. Tabs set to "For a while" or "Always" can reach every non-restricted tab while that choice is in effect. Developer tools follow the same Off / For a while / Always choice, separately.

## Screenshot

The `screenshot` tool returns viewport captures (`jpeg` by default, or `png`) and full-page CDP captures (`png` by default, or `jpeg`) to the connected server as job results, restoring the previously active tab after capturing an inactive tab. There is no side-panel preview.

Every screenshot and every PDF first asks each frame for its origin, whether a password field is in use, and how many frames it holds. The checks run in this order: every frame must have answered; no frame may show a protected server; then **Allow sensitive screenshots and PDFs** lifts the rest, which are the exclusion list and password fields in use. The first two hold whatever that setting says. `access-policy.ts` alone decides which servers are protected, for tools, screenshots and sync.

## Session sync

`SessionSync` captures, seals and applies sessions on request from the side panel, one operation at a time. The panel sends the server, the credential generation, the workspace and the policy it showed with each request, finding sites included, and a request made under others is refused. The same is checked again before each request for a single site and each cookie or storage write. `tank-session-transport` carries the sealed bundles to Tank's `/v1/computer/browser-sessions` and back. Settings are changed by partial updates that are merged with the stored policy. See [SESSION-SYNC.md](SESSION-SYNC.md).

## Google sign-in return

`sign-in-return.ts` is off unless the build names a Desk (`DESK_ORIGINS`, checked by `scripts/desk-origins.ts`). It uses only the addresses of tabs, which the `tabs` permission shows:

1. Desk opens its own page `/oauth/start#to=<Google's address>` in the tab of the sign-in, and that page goes on to Google. The extension takes it only from a named Desk, only for Google's sign-in page and only with `http://127.0.0.1:47615` as the way back. It keeps the tab, the Desk, the `state` and the time in `chrome.storage.session`.
2. When the same tab comes to `http://127.0.0.1:47615/` with the same `state` within 10 minutes, the entry is removed first. Then the tab goes to `/oauth/return#state=…&code=…` of that Desk. Only `state` and `code` (or `error`) are passed on, and never stored or logged.
3. Desk takes only the `state` that it waits for, once.

Every other address stays as it is. Nothing listens on that port.

## Security notes

- No `externally_connectable` and no web-page messaging into the extension.
- The extension enforces the scope it advertises on every tool call: its own tab group, optional host allowlist, and Developer tools off, timed, or always on.
- `protectedOrigins` (collected from `/.well-known/executor`, OAuth discovery, and session open) block access, scripting, CDP attachment, and post-redirect `navigate` / `tabs.open` landings on any Executor server or AuthKit origin.
- `navigate` / `tabs.open` only allow `http:` and `https:` URLs.
- Dashboard disconnects (`4100` / `410`) persist across service worker restarts until explicit manual reconnect.

## Pause and take over

`agentsPaused` is part of the settings, so it survives a restart of the service worker and of Chrome. `executeAndPostResult` in `channel.ts` registers each job, then reads the setting, then starts the tool. Taking over first sets a flag in memory and ends every registered job, and then stores the setting. So it works at once, and a job either sees the pause or is ended by it. The flag is in the memory of the service worker, which Chrome may end when it is idle, so a pause that Chrome can't store lasts only until then. The answer, the toolbar icon and `pauseProblem` in the status say that. A setting that can't be read, or holds anything but `false`, counts as paused. Only `ping`, `session.status`, `session.stop` and `session.sync.status` are answered meanwhile; the rest gets `code: "USER_PAUSED"`. A Chrome call that had already been made can't be undone, and the answer of an ended action says so.

Letting go of a tab does not wait for the storage. `letGo` in `cdp-tools.ts` sends `Runtime.terminateExecution`, waits up to 250 ms for an answer, and then detaches the debugger either way. Current Chrome versions answer an extension with "not allowed for untrusted clients" (`Debugger.resume` with `terminateOnResume` too), so this helps only where Chrome allows it. What always holds is the 40 s limit that `Runtime.evaluate` was started with: Chrome keeps to it after the detach, and it ends a script that never pauses. Timers and promises that a script had already scheduled may run until the tab is reloaded.

What the agent does now is kept in `chrome.storage.session` for the panel, and never has page text, typed text or addresses in it. The activity list keeps to the same: no typed keys, no searched text, only the plain start of a selector (tags, ids and classes, up to the first other character), and a fixed sentence for each error code instead of what the page or Chrome said. Entries of earlier versions are cleaned when they are read. `chrome.storage.local` and `session` are open to the extension's own pages only, not to scripts in web pages.
