# Executor Browser

Chrome MV3 side panel that pairs your browser with **Executor** over localhost or Tailscale so agents can drive tabs without a companion process or native messaging host.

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

- **Find and sign in in one step.** Discovers Executor on this machine (`http://127.0.0.1:4312`) or resolves a bare tailnet hostname. On self-hosted Executor, **Sign in with Executor** runs RFC 8628 OAuth Device Authorization in a browser tab with automatic rotating refresh tokens (and revokes tokens on disconnect). Personal and local server **API keys** remain supported as a first-class option.
- **One status screen, always live.** Shows the connection name, live status, active agent call, and group tab count (or `All Chrome tabs`), updating automatically on storage, tab, and focus changes.
- **Scoped access controls.** Keep **Developer tools (CDP)** off and **Tabs** limited to the Executor tab group by default, restrict the group to specific domains, open a timed window (`15 min` / `30 min` / `1 hour` / `2 hours`), or leave either setting always on (with a warning if both are always on).
- **Transparent agent details & activity.** Expand **What agents can do** for the endpoint, bare `connection`, and display address (`tools.browser.user.<connection>`), or expand **Activity** to inspect and clear recent agent actions.
- **Multi-browser support.** Each browser gets a platform-and-browser connection name by default (for example `linux-chrome`, `mac-chrome`, or `win-edge`). You can rename it inline from the side panel or customize the Chrome **Tab group title** in inline Settings (reconnects live when changed).

## Calling this browser from agents

Agents call the Executor browser channel at `POST <base>/api/browser-bridge/mcp` using short tool names (`ping`, `navigate`, `snapshot`, `click`, `type`, `screenshot`, `evaluate`, and more; 32 tools total). Pass the optional bare `connection` name (for example `"linux-chrome"` or `"work"`), not the dotted display address:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "navigate",
    "arguments": {
      "connection": "linux-chrome",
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

## Install

Requires [Bun](https://bun.sh) and an Executor v2 local server (`http://127.0.0.1:4312`) or self-hosted instance with the browser channel enabled.

```bash
bun install
bun run build
```

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `extension/`.
2. Click the extension icon to open the side panel.
3. On self-hosted Executor, click **Sign in with Executor** and approve **All apps** in the browser tab that opens (or expand **Or use an API key**). On local Executor, paste the local server API key and click **Connect**.
4. On first connect, the extension creates the **Executor** tab group automatically. Agents can open new tabs in it directly, or click **Add current tab to Executor** in the side panel.

## Architecture

```text
Agent  →  POST /api/browser-bridge/mcp  →  Executor browser channel
          optional bare connection         │
Extension ←── long-poll jobs / POST results ──┘
    │
    └── src/background (Effect v4 ManagedRuntime + BrowserChannel + BrowserTools)
        └── chrome.tabs / scripting / debugger (enforced by AccessPolicy)
```

- `src/contracts/`: Effect `Schema` definitions, tagged errors, RPC union, and `Context.Service` interfaces.
- `src/implementation/`: Effect v4 services (`SettingsStore`, `BrowserTools`, `CdpTools`, `BrowserChannel`, `oauth`, `discovery`, `access-policy`, `activity`, `redact`, `key-help`).
- `src/background/`: MV3 service worker entry point bundled to `extension/background.js`.
- `src/ui/`, `src/panel/`, `src/options/`: React 19 + `@effect/atom-react` side panel and Options UI styled with Tailwind CSS v4 and Hugeicons.
- `public/`: `manifest.json`, status icons, and vendored Geist fonts copied into `extension/` on build.

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/BRIDGE-MODES.md](docs/BRIDGE-MODES.md).

## Develop

```bash
bun run dev        # interactive side-panel preview (http://localhost:5173/sidebar.html)
bun run build      # build unpacked MV3 extension into extension/
bun run package    # build & zip release archive into dist/executor-browser-v<version>.zip
bun run check      # oxfmt --check, oxlint, tsc --noEmit, build, vitest
npm test           # vitest run
```

Reload `extension/` in `chrome://extensions` after rebuilding.

## Version

`public/manifest.json` is the single source of truth for the extension version. The side panel footer and session identity read it at runtime via `chrome.runtime.getManifest().version`.
