# Executor Browser

Chrome MV3 side panel that pairs your live Chrome browser with **Executor** (Local, Self-Host, or Executor Cloud) so agents can drive tabs with scoped controls and no companion process or native messaging host.

Built on Executor v2's stack: TypeScript, Effect v4 (`effect`, `@effect/atom-react`), React 19, Tailwind CSS v4 (vendored Geist fonts), Radix UI, Hugeicons, Vite, Vitest, `oxfmt`, and `oxlint`.

## Screenshots

<table>
  <tr>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-setup.png" alt="Setup view showing Sign in with Executor and collapsible API key fallback" width="320" />
      <br />
      <sub><strong>Setup</strong>: Sign in with Executor (OAuth device flow) or expand API key</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-connected.png" alt="Connected view with site allowlist chip and expanded agent call details" width="320" />
      <br />
      <sub><strong>Connected</strong>: live status, site allowlist chips, and copyable MCP details</sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-timed-window.png" alt="Timed window view with duration picker and active countdown" width="320" />
      <br />
      <sub><strong>Timed window</strong>: open CDP or all tabs for 15 min to 2 hours, stop anytime</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/screenshots/panel-wide-open.png" alt="Wide open view showing All Chrome tabs and amber safety warning" width="320" />
      <br />
      <sub><strong>Always-on guardrails</strong>: explicit warning when both CDP and all tabs stay on</sub>
    </td>
  </tr>
</table>

## What it does

- **Works with Local, Self-Host, and Executor Cloud.** Discovers Executor on this machine (`http://127.0.0.1:4312`), resolves a bare tailnet hostname, or connects to Executor Cloud (`https://app.executor.sh` or `https://api.executor.sh` via `/.well-known/executor` discovery). On Cloud and self-hosted Executor, **Sign in with Executor** runs RFC 8628 OAuth Device Authorization in a browser tab with automatic rotating refresh tokens (and revokes tokens on disconnect). Personal and local server **API keys** remain supported as a first-class option.
- **Push WebSockets on Cloud, long-poll everywhere else.** Uses hibernatable WebSockets (with short-lived single-use tickets, 20s keepalive pings, and proactive drain rotation) when the host advertises WebSocket support on Executor Cloud, with automatic fallback to authenticated HTTPS long-poll on local, self-host, or restricted networks.
- **One status screen, always live.** Shows the connection name, live status, active agent call, and current tab group status (`Add current tab to Executor` or `Current tab is in Executor` with one-click `Remove`, disabled on Chrome internal and Executor tabs), updating automatically on storage, tab, and focus changes.
- **Scoped access controls.** Keep **Developer tools (CDP)** off and **Tabs** limited to the Executor tab group by default, restrict the group to specific domains, open a timed window (`15 min` / `30 min` / `1 hour` / `2 hours`) right under the setting you toggle, or leave either setting always on (with a warning if both are always on).
- **Native CDP input and dialog handling.** When **Developer tools (CDP)** are enabled, foreground `click`, `dblclick`, `hover`, and `press` dispatch trusted CDP input (with line-rect hit-testing and obscured-element detection), and `evaluate`, `click`, `dblclick`, `press`, and `type({ submit: true })` race JavaScript dialogs so modal `alert`/`confirm`/`prompt` boxes never wedge the session.
- **Transparent agent details and activity.** Expand **What agents can do** for the endpoint, bare `connection`, and display address (`tools.browser.user.<connection>`), or expand **Activity** to inspect and clear recent agent actions.
- **Multi-browser support.** Each browser gets a `browser-os` connection name by default (for example `chrome-linux`, `chrome-mac`, or `edge-win`). Rename it inline from the side panel or customize the Chrome **Tab group title** in inline Settings (reconnects live when changed).

## Local vs Self-Host vs Executor Cloud

Executor Browser connects to all three Executor v2 environments using the same extension and tool surface:

| Environment        | Address                                          | Authentication                               | Transport                                                   | Dashboard & App                                                          |
| ------------------ | ------------------------------------------------ | -------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| **Local**          | `http://127.0.0.1:4312`                          | Local server API key or local OAuth consent  | Authenticated HTTP long-poll                                | `/browsers` + built-in **Executor Browser** app                          |
| **Self-Host**      | Your HTTPS / Tailscale URL                       | **Sign in with Executor** (OAuth) or API key | Authenticated HTTPS long-poll                               | `/org/:slug/browsers` + auto-linked **Executor Browser** app             |
| **Executor Cloud** | `https://app.executor.sh` (or `api.executor.sh`) | **Sign in with Executor** (OAuth) or API key | Hibernatable WebSocket push (with HTTPS long-poll fallback) | `/org/:slug/browsers` + auto-linked **Executor Browser** app (DO-backed) |

- **Automatic app linking and scoped keys:** On Self-Host and Executor Cloud, connecting a browser automatically links the **Executor Browser** app in your organization (for owners/admins) with a dedicated browser-MCP-only API key that cannot access general API routes or other apps.
- **Built-in `browser-control` skill:** The Executor host automatically serves the `browser-control` skill alongside the **Executor Browser** app. Connected agents read it to learn the fast `snapshot` / `find` / `act` / `wait` loop, `execute` script batching, multi-browser `connection` routing, DevTools (CDP) capabilities, and access boundaries without custom prompting.

## Calling this browser from agents

Agents connected to Executor use the **Executor Browser** app directly (guided by its built-in `browser-control` skill), or call the direct MCP endpoint at `POST <base>/api/browser-bridge/mcp` using short tool names (`ping`, `navigate`, `snapshot`, `find`, `wait`, `click`, `type`, `press`, `select`, `check`, `scroll`, `upload`, `screenshot`, `evaluate`, `console.list`, `network.list`, `dialog.handle`, `pdf`, `viewport.set`, and more; 32 tools total). Pass the optional bare `connection` name (for example `"chrome-linux"` or `"work"`), not the dotted display address:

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

The side panel displays `tools.browser.user.<connection>` so multiple connected browsers can be told apart.

## Access controls & security

| Control                   | Options                                    | Default           |
| ------------------------- | ------------------------------------------ | ----------------- |
| **Developer tools (CDP)** | `Off` · `For a while` · `Always`           | `Off`             |
| **Tabs**                  | `This group` · `For a while` · `Always`    | `This group`      |
| **Sites in the group**    | Optional domain allowlist chips            | Any site in group |
| **Timed window**          | `15 min` · `30 min` · `1 hour` · `2 hours` | `30 min`          |

- No `externally_connectable`, no web-page messaging, and no local native messaging host.
- No remote scripts, stylesheets, or CDN fonts. Geist Sans and Geist Mono are vendored locally.
- Navigation is restricted to `http:` and `https:` URLs, and access policy is enforced inside the extension on every tool call.
- **Protected Executor origins:** Origins advertised by discovery, OAuth, and session open (`app`, `api`, `mcp`, AuthKit, and local server origins) are automatically excluded from tab access, frame scripting, CDP attachment, and post-redirect `navigate` / `tabs.open` landings.
- **Persistent disconnects:** Disconnecting from the Executor dashboard persists across Chrome service worker restarts until you explicitly reconnect in the side panel.

## Install

Requires Chrome 116+ and an Executor v2 instance (Local at `http://127.0.0.1:4312`, Self-Host, or Executor Cloud) with the browser channel enabled.

### Option A: Pre-built release zip

1. Download `executor-browser-v0.1.0.zip` from [GitHub Releases](https://github.com/tzarebczan/executor-browser/releases) and unzip it.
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
2. On Executor Cloud or self-hosted Executor, click **Sign in with Executor** and approve **All apps** in the browser tab that opens (or expand **Or use an API key**). On local Executor, paste the local server API key and click **Connect**.
3. On first connect, the extension creates the **Executor** tab group automatically. Agents can open new tabs in it directly, or click **Add current tab to Executor** in the side panel.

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
- `src/implementation/`: Effect v4 services (`SettingsStore`, `BrowserTools`, `CdpTools`, `BrowserChannel`, `oauth`, `discovery`, `access-policy`, `activity`, `redact`, `key-help`, `browser-identity`).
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
