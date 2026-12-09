# Browser drive mode

Executor Browser supports **one** drive architecture: a reverse bridge initiated outbound by the extension to Executor, with zero local companion processes or native messaging hosts.

## Reverse bridge

|                   |                                                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Client**        | This extension (Chrome MV3 service worker + side panel)                                                                                                                       |
| **Transport**     | Hibernatable WebSocket push on Executor Cloud (automatic fallback to authenticated HTTPS long-poll on Local, Self-Host, or networks that block WebSockets)                    |
| **Tools**         | Short names on `POST /api/browser-bridge/mcp`, with optional bare `connection`. The display name is `tools.browser.user.<connection>`. One connection per extension instance. |
| **Local process** | None                                                                                                                                                                          |

```text
Agent -> Executor browser channel -> pending job
Extension <- WebSocket push (Cloud) or GET /jobs <-
Extension -> runBrowserTool -> WS result or POST /result
```

### Requirements

- Executor v2 on this machine (`http://127.0.0.1:4312`), a self-hosted Executor instance, or Executor Cloud (`https://app.executor.sh`)
- **Sign in with Executor** (OAuth Device Flow on Cloud/self-host) or an Executor API key
- No pre-existing tab required: on first connect the extension creates the **Executor** tab group, and agents can open tabs directly with `tabs.open` / `navigate` (or you can add any existing tab from the side panel)

### Not in scope (removed)

- **Native messaging host** (former path C / external binary)
- **Lab companion** on `:9230` (former Node CDP MCP process)

Those paths required separate local daemons, expanded the local attack surface, and split "connected" from "drive ready." Built-in scoped Developer tools (CDP) inside the extension replaces them cleanly with explicit `Off` / `For a while` / `Always` controls.
