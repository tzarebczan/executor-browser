# Session sync

Moves signed-in browser sessions between Chrome and Tank as `SessionBundle v1`, sealed inside the extension. A server stores and forwards the bundles and can't open them.

> **Status:** the extension speaks Tank's `/v1/computer/browser-sessions` (X69). A Tank has to accept requests from the extension before it works from Chrome. The Tank simulator of 2026-12-25 does not: Chrome sends `Origin: chrome-extension://<id>` with each `PUT` and `DELETE`, and `Sec-Fetch-Site: none` without an `Origin` with each `GET`. The simulator answers both with `403 connect.origin_refused`, and its `allowOrigins` takes only `http` and `https` origins. It also has no `/api/browser-bridge/sessions`, which the panel asks when it connects. A server without the X69 routes gives "This server does not support session sync yet.", and no session data is read or sent.

## What the user controls

| Setting                        | Default                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| Session sync                   | On once paired. Nothing is selected or sent until you do it.                                     |
| What                           | Cookies & sign-ins, open tabs, site storage. Database names are off.                             |
| Where                          | Browser-TEE, Desktop, This browser (Tank's in-tab browser). Home is off.                         |
| Only sync to verified hardware | Off. While it is on, nothing is sent unless Tank says it runs on verified confidential hardware. |
| Workspace                      | `default`, `personal` or `work`, each with an optional list of allowed sites.                    |
| Excluded sites                 | Banks, crypto, password managers, health and tax. Editable. Covers subdomains.                   |

**Cookie permission.** `cookies` is an optional Chrome permission. Chrome asks for it when you press **Pull sessions into Tank**, **Sync** or **Bring updates back** while **Cookies & sign-ins** is on. Without it those buttons say what is missing, and tabs and site storage can still be synced with **Cookies & sign-ins** off.

**Local browsers.** Desktop, Chrome and the in-tab browser count as much as a Browser-TEE. Nothing asks for verified hardware unless the user turns that on. A choice that was already saved stays as it is.

**Where is not enforced.** X69 has no field for a place, so Tank does not get this list. With nothing selected, nothing is sent. Otherwise any browser that has the sync key and may read the bundles can open them.

**Damaged settings.** If the stored sync settings can't be read, or name a workspace that does not exist, sync is switched off until you pick a workspace and turn it on again. They are never replaced by the defaults.

Never synced: private windows, plain `http:` sites, Chrome's own pages, and the paired server's origins.

Limits: site storage is read and restored only through an open tab of that site, up to 512,000 characters. Partitioned (CHIPS) cookies are not included. A parent-domain cookie travels with each selected site it reaches, so excluding `accounts.example.com` does not keep `.example.com` cookies out of `mail.example.com`; exclude `example.com` for that. Applying a bundle sets cookies and storage and removes none. One ciphertext may have up to 512 KiB, which is the limit of Tank; a larger site is left out and counted. Tank keeps 64 sites in a workspace and 200 in all.

**Changes while a sync runs.** Finding, sending and applying each carry the server, the sign-in (a counter, never the credential), the workspace and the policy that the panel showed, and are refused when any of them differs from what is stored. The panel locks its sync controls until the operation ends. A change made elsewhere, such as in a second window, is noticed before each request that sends data, before every single cookie write, and before each site's page storage is restored; what is left is then not written. Page storage (`localStorage` and `sessionStorage` together) is one unit: a single script writes it inside the page, after checking there that the page still belongs to that site. A change made once that script has been sent does not stop it, so that a site is not left with half of its storage.

## Keys

The extension makes a random 256-bit sync key. The user copies it to Tank once (**Sync controls → Copy sync key**), or pastes the key of another browser. It is kept in `chrome.storage.local`, is not part of the settings, and is never sent to the server or offered to agents.

- Sealing key: HKDF-SHA-256 of the sync key, with a random 16-byte `salt` and `info = JSON.stringify(["tank/session-bundle/v1/seal", workspaceId])`.
- `keyId`: `sk1_` and the hex of 128 bits of HKDF-SHA-256 with an empty salt and `info = "tank/session-bundle/v1/key-id"`.
- Cipher: AES-256-GCM, random 12-byte `iv`, additional data `JSON.stringify([schema, workspaceId, origin, bundleVersion, keyId])`.
- `digest`: `sha256:` and the hex SHA-256 of `JSON.stringify([additionalData, salt, iv, ciphertext])`.

Binary fields are base64url without padding. `bundleVersion` is an integer that must grow with every new state of an origin. The extension refuses a bundle that is not newer than what it last sent or applied in full. A bundle is applied in full only when every kind of data that is switched on and present in it was put back. Chrome can't take back open tabs or database names, so a bundle with those counts as restored in part while **Open tabs** or **Database names** is on. One that was restored only in part, that waits for an open tab, or that holds nothing Chrome can take back is not used up and can be tried again; a retry sets its cookies again.

- `keyFingerprint`: the hex SHA-256 of the 32 bytes of the sync key. A browser with another key sees that before it fetches a bundle.

**Public suffixes.** A cookie for a whole public suffix (`com`, `co.uk`, `github.io`, `pages.dev`) is left out when a site is read, and a bundle that holds one is neither sealed nor opened. The list is the Public Suffix List with its private part, from `tldts`. A cookie only for the host itself is no such cookie. The vault of Desk v2 refuses single labels such as `com`, but on 2026-12-25 it did not know longer suffixes.

**The server can see** the origin, workspace, version, size and time of each bundle, the fingerprint and `keyId` of the key, and the label of the browser that sent it. It can't see cookies, storage, tab addresses or titles.

## Endpoint

Tank's `/v1/computer/browser-sessions`, with the bearer credential of the paired server in the `Authorization` header and nowhere else. The address must be `https:`, or `http:` on this computer. Shapes: `src/contracts/tank-browser-sessions.ts`. Client: `src/implementation/tank-session-transport.ts`. An answer with an unknown, missing or contradicting field is an error.

| Call                                                                                    | Request                                    |
| --------------------------------------------------------------------------------------- | ------------------------------------------ |
| `list({ workspaceId?, origin? })`                                                       | `GET`                                      |
| `get(id)`                                                                               | `GET /:id`                                 |
| `put({ envelope, keyFingerprint?, sourceDevice?, hardwarePosture?, expectedVersion? })` | `PUT`                                      |
| `remove(id)`                                                                            | `DELETE /:id`                              |
| `clear({ workspaceId })`, `clear({ all: true })`                                        | `DELETE ?workspaceId=`, `DELETE ?all=true` |

The panel uses `list`, `get` and `put`. Nothing in it calls `remove` or `clear` yet.

**Sending** lists the workspace first, and then puts one site at a time with the `version` it saw as `expectedVersion` (`0` for a new site). On `409 browser_sessions.version_conflict` another browser was faster: its bundle stays, the site is counted, and the other sites go on. Pressing **Sync** again replaces it. When a push ends early, the receipt has what Tank took until then.

**Bringing back** lists the workspace and fetches one bundle at a time. Excluded sites and bundles of another key are not fetched.

**Trust.** With **Only sync to verified hardware** on, the extension believes what Tank says about itself; it does not check an attestation. `hardwarePosture` is what the sender says about itself, and the extension always says `local`. What keeps a session closed is the sync key, so give it only to a browser you trust.

Agents can call `session.sync.status` (on or off, workspace, last count). They can't start a sync, apply one, list sites or read the key.
