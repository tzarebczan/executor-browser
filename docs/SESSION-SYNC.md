# Session sync

Moves signed-in browser sessions between Chrome and Tank as `SessionBundle v1`, sealed inside the extension. A server stores and forwards the bundles and can't open them.

> **Status:** this is the extension's half. A server must implement the endpoint below. Until it does, the panel says "This server does not support session sync yet." and no session data is read or sent.

## What the user controls

| Setting                            | Default                                                                                |
| ---------------------------------- | -------------------------------------------------------------------------------------- |
| Session sync                       | On once paired. Nothing is sent until **Sync selected** is pressed.                    |
| What                               | Cookies & sign-ins, open tabs, site storage. Database names are off.                   |
| Where                              | Browser-TEE, Desktop, This browser (Tank's in-tab browser). Home is off.               |
| Sign-ins only to verified hardware | On. Desktop and other ordinary machines get no cookies or site storage while it is on. |
| Workspace                          | `default`, `personal` or `work`, each with an optional list of allowed sites.          |
| Excluded sites                     | Banks, crypto, password managers, health and tax. Editable. Covers subdomains.         |

Never synced: private windows, plain `http:` sites, Chrome's own pages, and the paired server's origins.

Limits: site storage is read and restored only through an open tab of that site, up to 512,000 characters. Partitioned (CHIPS) cookies are not included. A parent-domain cookie travels with each selected site it reaches, so excluding `accounts.example.com` does not keep `.example.com` cookies out of `mail.example.com`; exclude `example.com` for that. Applying a bundle sets cookies and storage and removes none.

## Keys

The extension makes a random 256-bit sync key. The user copies it to Tank once (**Sync controls → Copy sync key**), or pastes the key of another browser. It is kept in `chrome.storage.local`, is not part of the settings, and is never sent to the server or offered to agents.

- Sealing key: HKDF-SHA-256 of the sync key, with a random 16-byte `salt` and `info = JSON.stringify(["tank/session-bundle/v1/seal", workspaceId])`.
- `keyId`: `sk1_` and the hex of 128 bits of HKDF-SHA-256 with an empty salt and `info = "tank/session-bundle/v1/key-id"`.
- Cipher: AES-256-GCM, random 12-byte `iv`, additional data `JSON.stringify([schema, workspaceId, origin, bundleVersion, keyId])`.
- `digest`: `sha256:` and the hex SHA-256 of `JSON.stringify([additionalData, salt, iv, ciphertext])`.

Binary fields are base64url without padding. `bundleVersion` is an integer that must grow with every new state of an origin. The extension refuses a bundle that is not newer than what it last sent or applied.

**The server can see** the origin, workspace, version, size and time of each bundle. It can't see cookies, storage, tab addresses or titles.

## Endpoint

`/api/browser-bridge/session-sync`, with the same bearer credential as the rest of the browser channel. `404`, `405` and `501` mean that it is not supported.

`GET ?workspaceId=<id>` returns the places a session can go:

```json
{ "targets": [{ "surface": "browser-tee", "posture": "verified" }] }
```

`surface` is `browser-tee`, `desktop-browser`, `wasm-browser` or `cvm-local`. `posture` is `verified`, `simulated`, `unverified` or `not-confidential`. With `&include=bundles` the answer also has `bundles`, the newest sealed bundle of each origin.

`POST` stores up to 20 bundles and must answer `{ "accepted": <count> }`:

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
