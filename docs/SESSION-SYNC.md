# Session sync

Moves signed-in browser sessions between Chrome and Tank as `SessionBundle v1`, sealed inside the extension. A server stores and forwards the bundles and can't open them.

> **Status:** this is the extension's half. A server must implement the endpoint below. Until it does, the panel says "This server does not support session sync yet." and no session data is read or sent.

## What the user controls

| Setting                        | Default                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| Session sync                   | On once paired. Nothing is selected or sent until you do it.                            |
| What                           | Cookies & sign-ins, open tabs, site storage. Database names are off.                    |
| Where                          | Browser-TEE, Desktop, This browser (Tank's in-tab browser). Home is off.                |
| Only sync to verified hardware | On. Desktop and other ordinary machines get nothing while it is on, whatever is synced. |
| Workspace                      | `default`, `personal` or `work`, each with an optional list of allowed sites.           |
| Excluded sites                 | Banks, crypto, password managers, health and tax. Editable. Covers subdomains.          |

**Cookie permission.** `cookies` is an optional Chrome permission. Chrome asks for it when you press **Pull sessions into Tank**, **Sync** or **Bring updates back** while **Cookies & sign-ins** is on. Without it those buttons say what is missing, and tabs and site storage can still be synced with **Cookies & sign-ins** off.

**Damaged settings.** If the stored sync settings can't be read, or name a workspace that does not exist, sync is switched off until you pick a workspace and turn it on again. They are never replaced by the defaults.

Never synced: private windows, plain `http:` sites, Chrome's own pages, and the paired server's origins.

Limits: site storage is read and restored only through an open tab of that site, up to 512,000 characters. Partitioned (CHIPS) cookies are not included. A parent-domain cookie travels with each selected site it reaches, so excluding `accounts.example.com` does not keep `.example.com` cookies out of `mail.example.com`; exclude `example.com` for that. Applying a bundle sets cookies and storage and removes none. One sealed bundle may take up to 900,000 bytes as JSON, in both directions; a larger site is left out and counted.

**Changes while a sync runs.** Finding, sending and applying each carry the server, the sign-in (a counter, never the credential), the workspace and the policy that the panel showed, and are refused when any of them differs from what is stored. The panel locks its sync controls until the operation ends. A change made elsewhere, such as in a second window, is noticed before each request that sends data, before every single cookie write, and before each site's page storage is restored; what is left is then not written. Page storage (`localStorage` and `sessionStorage` together) is one unit: a single script writes it inside the page, after checking there that the page still belongs to that site. A change made once that script has been sent does not stop it, so that a site is not left with half of its storage.

## Keys

The extension makes a random 256-bit sync key. The user copies it to Tank once (**Sync controls → Copy sync key**), or pastes the key of another browser. It is kept in `chrome.storage.local`, is not part of the settings, and is never sent to the server or offered to agents.

- Sealing key: HKDF-SHA-256 of the sync key, with a random 16-byte `salt` and `info = JSON.stringify(["tank/session-bundle/v1/seal", workspaceId])`.
- `keyId`: `sk1_` and the hex of 128 bits of HKDF-SHA-256 with an empty salt and `info = "tank/session-bundle/v1/key-id"`.
- Cipher: AES-256-GCM, random 12-byte `iv`, additional data `JSON.stringify([schema, workspaceId, origin, bundleVersion, keyId])`.
- `digest`: `sha256:` and the hex SHA-256 of `JSON.stringify([additionalData, salt, iv, ciphertext])`.

Binary fields are base64url without padding. `bundleVersion` is an integer that must grow with every new state of an origin. The extension refuses a bundle that is not newer than what it last sent or applied in full. A bundle is applied in full only when every kind of data that is switched on and present in it was put back. Chrome can't take back open tabs or database names, so a bundle with those counts as restored in part while **Open tabs** or **Database names** is on. One that was restored only in part, that waits for an open tab, or that holds nothing Chrome can take back is not used up and can be tried again; a retry sets its cookies again.

**The server can see** the origin, workspace, version, size and time of each bundle. It can't see cookies, storage, tab addresses or titles.

## Endpoint

`/api/browser-bridge/session-sync`, with the same bearer credential as the rest of the browser channel. `404`, `405` and `501` mean that it is not supported.

`GET ?workspaceId=<id>` returns the places a session can go:

```json
{ "targets": [{ "surface": "browser-tee", "posture": "verified" }] }
```

`surface` is `browser-tee`, `desktop-browser`, `wasm-browser` or `cvm-local`. `posture` is `verified`, `simulated`, `unverified` or `not-confidential`. With `&include=bundles` the answer also has `bundles`, the newest sealed bundle of each origin. The extension stops reading an answer after 64,000 bytes, or 32,000,000 with bundles, and refuses more than 1,000 bundles. An answer without the `targets`, `bundles` or `accepted` it was asked for is an error, not an empty answer.

`POST` stores up to 20 bundles, in at most 1,000,000 bytes, and must answer `{ "accepted": <count> }`:

```json
{
  "schema": "tank/session-push/v1",
  "workspaceId": "default",
  "targets": ["browser-tee"],
  "bundles": [{ "schema": "tank/session-bundle/v1", "origin": "https://github.com", "...": "..." }]
}
```

**Trust.** The extension believes the `posture` that the server reports; it does not check an attestation itself. What keeps a session closed is the sync key, so give it only to a Tank you trust. Whoever holds the key must check the target's attestation before opening a bundle there.

Agents can call `session.sync.status` (on or off, workspace, last count). They can't start a sync, apply one, list sites or read the key.
