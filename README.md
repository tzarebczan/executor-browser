# Tank Browser

Chrome MV3 side panel that pairs your live Chrome browser with **Tank** or **Executor** (Local, Self-Host, Executor Cloud, or Home Tank) so agents can drive tabs with scoped controls and no companion process or native messaging host.

Built on Executor v2's stack: TypeScript, Effect v4 (`effect`, `@effect/atom-react`), React 19, Tailwind CSS v4 (vendored Geist fonts), Radix UI, Hugeicons, Vite, Vitest, `oxfmt`, and `oxlint`.

## Screenshots

<table>
  <tr>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-setup.png" alt="Setup view with one Connect to Tank button" width="320" />
      <br />
      <sub><strong>Connect</strong>: one button, or an API key</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-connected.png" alt="Connected view with session sync and tab controls" width="320" />
      <br />
      <sub><strong>Connected</strong>: session sync and what agents may use</sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-agent-active.png" alt="Agent active, with a Take over button" width="320" />
      <br />
      <sub><strong>Agent active</strong>: what it does now, and Take over</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-paused.png" alt="Paused view: you are in control" width="320" />
      <br />
      <sub><strong>Paused</strong>: agents wait until you let them continue</sub>
    </td>
  </tr>
</table>

## What it does

- **Take over at any time.** The panel, the toolbar icon and the tab group's title show when an agent is at work. **Take over** (or a keyboard shortcut from any tab: `Alt+Shift+P` is suggested to Chrome, the options page shows the one that is really set, and you change it at `chrome://extensions/shortcuts`) stops the running action, detaches developer tools, and refuses everything after it with `USER_PAUSED` until you press **Let agents continue**. It can't undo what was already done, and it can't call back a script that already runs in the page. The extension asks Chrome to end it, but current Chrome versions refuse that to extensions, so a script that keeps the page busy may go on for up to 40 seconds, and timers or promises it had already scheduled until you reload the tab. **Reload the tab** to be rid of them. The pause survives a restart of Chrome once it is saved. If Chrome can't save it, the panel and the toolbar icon say so, and it lasts only while the extension stays awake. `session.status` still answers, with `paused: true`, so that an agent can see why.
- **Works with Local, Self-Host, and Executor Cloud.** Discovers Executor on this machine (`http://127.0.0.1:4312`), resolves a bare tailnet hostname, or connects to Executor Cloud (`https://app.executor.sh` or `https://api.executor.sh` via `/.well-known/executor` discovery). On Cloud and self-hosted Executor, **Sign in with Executor** runs RFC 8628 OAuth Device Authorization in a browser tab with automatic rotating refresh tokens (and revokes tokens on disconnect). Personal and local server **API keys** remain supported as a first-class option.
- **Push WebSockets on Cloud, long-poll everywhere else.** Uses hibernatable WebSockets (with short-lived single-use tickets, 20s keepalive pings, and proactive drain rotation) when the host advertises WebSocket support on Executor Cloud, with automatic fallback to authenticated HTTPS long-poll on local, self-host, or restricted networks.
- **One status screen, always live.** Shows the connection name, live status, active agent call, and current tab group status (**Add current tab to Tank** or **Current tab is in Tank** with one-click **Remove**, disabled on Chrome's own and the server's tabs), updating automatically on storage, tab, and focus changes.
- **Scoped access controls.** Keep **Developer tools (CDP)** off and **Tabs** limited to the agents' tab group by default, restrict the group to specific domains, open a timed window (`15 min` / `30 min` / `1 hour` / `2 hours`) right under the setting you toggle, or leave either setting always on (with a warning if both are always on).
- **Native CDP input and dialog handling.** When **Developer tools (CDP)** are enabled, active top-frame `click`, `dblclick`, `hover`, and `press` dispatch trusted CDP input (with line-rect hit-testing and obscured-element detection), and `evaluate`, `click`, `dblclick`, `press`, and `type({ submit: true })` report JavaScript dialogs so the agent can handle them without replaying the action.
- **Transparent agent details and activity.** Expand **Connection details** for the endpoint, bare `connection`, and display address (`tools.browser.user.<connection>`), or expand **Activity** to inspect and clear recent agent actions.
- **Session sync.** Choose the sites you are signed in to and sync them with Tank, end-to-end encrypted. Then **Sync now** sends them again, **Synced sessions** shows what Tank has, and **Clear synced sessions** removes it. Controls per site and workspace. It uses Tank's `/v1/computer/browser-sessions`; which servers work today is in the status note there. See [docs/SESSION-SYNC.md](docs/SESSION-SYNC.md).
- **One action set for elements and coordinates.** Snapshots name elements `@e1`, `@e2`, …, and `act` takes the same actions as Desk's `BrowserControl`, plus coordinate clicks, drags and hotkeys.
- **Multi-browser support.** Each browser gets a `browser-os` connection name by default (for example `chrome-linux`, `chrome-mac`, or `edge-win`). Rename it inline from the side panel or customize the **Tab group name** in Settings (reconnects live when changed).

## Local vs Self-Host vs Executor Cloud

Executor Browser connects to all three Executor v2 environments using the same extension and tool surface:

| Environment        | Address                                          | Authentication                              | Transport                                                   | Dashboard & App                                                          |
| ------------------ | ------------------------------------------------ | ------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| **Local**          | `http://127.0.0.1:4312`                          | Local server API key or local OAuth consent | Authenticated HTTP long-poll                                | `/browsers` + built-in **Executor Browser** app                          |
| **Self-Host**      | Your HTTPS / Tailscale URL                       | **Connect to Tank** (OAuth) or API key      | Authenticated HTTPS long-poll                               | `/org/:slug/browsers` + auto-linked **Executor Browser** app             |
| **Executor Cloud** | `https://app.executor.sh` (or `api.executor.sh`) | **Connect to Tank** (OAuth) or API key      | Hibernatable WebSocket push (with HTTPS long-poll fallback) | `/org/:slug/browsers` + auto-linked **Executor Browser** app (DO-backed) |

- **Automatic app linking and scoped keys:** On Self-Host and Executor Cloud, connecting a browser automatically links the **Executor Browser** app in your organization (for owners/admins) with a dedicated browser-MCP-only API key that cannot access general API routes or other apps.
- **Built-in `browser-control` skill.** The installed Executor Browser app supplies the agent instructions. In Executor, call `skills({ app: "executor-browser", name: "browser-control" })` using the installed app's slug. Reloading the Chrome extension updates browser behavior. The skill changes when the app source is updated.

## Calling this browser from agents

Use Executor search to find the app's exact paths and linked account. In `execute`, an app call looks like `await tools["executor-browser"].session.status({ accountId, input: { connection: "chrome-linux" } })`. Check `isError` before reading `structuredContent`.

For a direct MCP client, use `POST <base>/api/browser-bridge/mcp` with short tool names. Pass the bare connection name from the side panel. This example navigates the selected browser.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "navigate",
    "arguments": {
      "connection": "chrome-linux",
      "url": "https://example.com"
    }
  }
}
```

The dotted `tools.browser.user.<connection>` address in the side panel is a display label.

- Pass `connection` when more than one browser is connected or another browser is reconnecting. Pass `tabId` to keep actions on one tab. If that tab closes, choose another tab explicitly.
- Use `nodeIndex` from the latest snapshot of the current document. Take a fresh snapshot after a reload, frame replacement, or removal of the target. With a selector from `find`, also pass its `frameId`.
- For an element, `wait` with `hidden` allows hidden or absent matches. Use `gone` for absence. With a URL alone, either state waits for the substring to disappear. With a URL and an element, the URL must match.
- Without a target, `type` requires a focused editable field. A targeted `press` fails if the element cannot receive focus. Native pointer actions reject covered elements.
- On compatible Cloud servers, socket refresh finishes dispatched actions and transfers queued calls to the replacement connection. Older servers lack the drain acknowledgement. If a call loses its result, inspect the page before repeating an action.

### Elements and coordinates

`snapshot` gives each element a `ref`, `role`, `name`, `interactive` and `box`, and returns a `snapshotId`. Every element tool takes `ref` in place of `nodeIndex`. A `ref` names an element of the latest snapshot; pass `snapshotId` too to have an older one refused. `snapshot({ "screenshot": true })` adds a picture.

`act` takes one action, either as `action` or as plain fields beside `tabId`:

| Kind                         | Fields                                   | Developer tools     |
| ---------------------------- | ---------------------------------------- | ------------------- |
| `click`, `dblclick`, `hover` | `ref`                                    | Not needed          |
| `type`                       | `ref`, `text`, `submit?`                 | Not needed          |
| `press`                      | `key`, `ref?`                            | Not needed          |
| `scroll`                     | `dx?`, `dy?`, `ref?`                     | Not needed          |
| `waitFor`                    | `text`, `gone?`, `timeoutMs?`            | Not needed          |
| `navigate`                   | `url`                                    | Not needed          |
| `screenshot`                 | `format?`, `quality?`, `fullPage?`       | Only for `fullPage` |
| `clickAt`                    | `x`, `y`, `button?`, `clicks?`, `space?` | Required            |
| `drag`                       | `fromX`, `fromY`, `toX`, `toY`, `space?` | Required            |
| `hotkey`                     | `keys`, modifiers first                  | Required            |

`clickAt`, `drag` and `hotkey` are also tools of their own. Coordinates are CSS pixels of the viewport, from 0 up to but not including its width and height, or 0 to 1 with `space: "normalized"`, which fits a screenshot at any pixel density. The tab must be in front.

The browser channel in current Executor releases accepts only the tool names and arguments it knows. `act`, `clickAt`, `drag`, `hotkey`, `session.sync.status`, `ref` and `snapshotId` work once the server lists them.

## Access controls & security

| Control                   | Options                                    | Default           |
| ------------------------- | ------------------------------------------ | ----------------- |
| **Developer tools (CDP)** | `Off` · `For a while` · `Always`           | `Off`             |
| **Tabs**                  | `Agent tabs` · `For a while` · `Always`    | `Agent tabs`      |
| **Sites agents may open** | Optional domain allowlist chips            | Any site in group |
| **Timed window**          | `15 min` · `30 min` · `1 hour` · `2 hours` | `30 min`          |

- **Screenshots and PDFs** are refused while a password field is focused or filled in, on sites excluded from session sync (also when one is embedded in another page), and when any frame of the page can't be checked. **Allow sensitive screenshots and PDFs** in the side panel lifts the first two, never an argument from an agent. A page that embeds the paired server, or that can't be checked in full, is always refused.
- **`cookies` permission:** optional. Chrome asks for it the first time you press a session sync button while **Sign-in sessions & cookies** is on. Everything else works without it, and you can take it back in Chrome's extension settings.
- No `externally_connectable`, no web-page messaging, and no local native messaging host.
- No remote scripts, stylesheets, or CDN fonts. Geist Sans and Geist Mono are vendored locally.
- Navigation is restricted to `http:` and `https:` URLs, and access policy is enforced inside the extension on every tool call.
- **Protected Executor origins:** Origins advertised by discovery, OAuth, and session open (`app`, `api`, `mcp`, AuthKit, and local server origins) are automatically excluded from tab access, frame scripting, CDP attachment, and post-redirect `navigate` / `tabs.open` landings.
- **Persistent disconnects:** Disconnecting from the Executor dashboard persists across Chrome service worker restarts until you explicitly reconnect in the side panel.

### Permissions

| Permission                                 | Why                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| `tabs`, `tabGroups`, `scripting`, all URLs | Agents read and act on pages in their tabs. Which tabs is checked on each call |
| `debugger`                                 | Developer tools only, attached only while you have them on                     |
| `storage`, `alarms`, `sidePanel`           | Settings, staying connected, the panel                                         |
| `downloads`                                | The `downloads.list` tool: file names and state, limited to allowed sites      |
| `cookies` (optional)                       | Session sync. Chrome asks on first use                                         |

## Install

Requires Chrome 116+ and an Executor v2 instance (Local at `http://127.0.0.1:4312`, Self-Host, or Executor Cloud) with the browser channel enabled.

### Option A: Pre-built release zip

1. Download the latest `executor-browser-v*.zip` from [GitHub Releases](https://github.com/tzarebczan/executor-browser/releases/latest) and unzip it.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the unzipped folder.

### Option B: Build from source

Requires [Bun](https://bun.sh):

```bash
bun install
bun run build
```

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `extension/`.

### Connect

1. Click the extension icon to open the side panel.
2. On Executor Cloud or self-hosted Executor, click **Connect to Tank** and approve **All apps** in the browser tab that opens (or expand **Use an API key instead**). On local Executor, paste the local server API key and click **Connect**.
3. On first connect, the extension creates the **Tank** tab group automatically (an existing **Executor** group keeps its name). Agents can open new tabs in it directly, or click **Add current tab to Tank** in the side panel.

## Architecture

```text
Agent  ->  POST /api/browser-bridge/mcp  ->  Executor browser channel
           optional bare connection          (Local, Self-Host, or Cloud DO)
                                              |
Extension <-- WebSocket push (Cloud) ---------+
          <-- or HTTPS long-poll / POST result
    |
    +-- src/background (Effect v4 ManagedRuntime + BrowserChannel + BrowserTools)
        +-- chrome.tabs / scripting / debugger (enforced by AccessPolicy)
```

- `src/contracts/`: Effect `Schema` definitions, tagged errors, RPC union, and `Context.Service` interfaces.
- `src/implementation/`: Effect v4 services (`SettingsStore`, `BrowserTools`, `CdpTools`, `BrowserChannel`, `oauth`, `discovery`, `access-policy`, `activity`, `redact`, `key-help`, `browser-identity`, `cua-tools`, `session-policy`, `session-seal`, `session-sync`, `tank-session-transport`, `public-suffix`).
- `src/background/`: MV3 service worker entry point bundled to `extension/background.js`.
- `src/ui/`, `src/panel/`, `src/options/`: React 19 + `@effect/atom-react` side panel and Options UI styled with Tailwind CSS v4 and Hugeicons.
- `public/`: `manifest.json`, status icons, and vendored Geist fonts copied into `extension/` on build.

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/BRIDGE-MODES.md](docs/BRIDGE-MODES.md).

## Develop

```bash
bun run dev        # interactive side-panel preview (http://localhost:5173/sidebar.html)
bun run build      # build unpacked MV3 extension into extension/
bun run package    # check, build, and zip release archive into dist/executor-browser-v<version>.zip
bun run check      # oxfmt --check, oxlint, tsc --noEmit, build, vitest
bun run test       # vitest run
```

Reload `extension/` in `chrome://extensions` after rebuilding.

## Version

`public/manifest.json` is the single source of truth for the extension version. The side panel footer and session identity read it at runtime via `chrome.runtime.getManifest().version`.
