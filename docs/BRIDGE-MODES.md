# How the browser connects

The extension initiates one outbound connection. It needs no desktop helper, native messaging host or open port. An agent requests an action through the paired server. The extension checks access, runs the tool and returns its result.

| Server                    | Connect with                                              | Delivery                                                |
| ------------------------- | --------------------------------------------------------- | ------------------------------------------------------- |
| Home with browser pairing | The Home address and the key issued for this extension ID | Long polling                                            |
| Local Executor            | A local key or sign-in if offered                         | Long polling                                            |
| Self-hosted Executor      | A key or sign-in if offered                               | Long polling                                            |
| Executor Cloud            | A key or sign-in                                          | WebSocket when offered, with long polling as a fallback |

Use HTTPS except for a local loopback address. The browser opens a session at `POST /api/browser-bridge/session`. With long polling it asks for work at `GET /api/browser-bridge/session/:id/jobs` and posts each answer to `/api/browser-bridge/session/:id/result`. Keep the pairing key out of addresses, screenshots and logs.

Home limits actions according to the permissions the owner chose for the pairing. For example, a pairing can allow reading a tab without allowing a click. Chrome's tab group, site and Developer tools settings can limit access further. Session sync is optional and needs [separate server support](SESSION-SYNC.md).

A browser can connect with no shared tabs. Agents with control can open a new tab in the extension's group. The user can add or remove a tab from the side panel.
