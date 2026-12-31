# Session sync

The extension copies selected sign-ins as `SessionBundle v1`. Both browsers can stay signed in. The extension seals each bundle before sending it. A server without the sync key sees metadata, including the site and workspace, but cannot open the bundle.

## Compatibility

Session sync needs `/v1/computer/browser-sessions`. On a paired Home, every request needs the pairing key. Writes and requests with an `Origin` header must come from the paired `chrome-extension://<id>`. Chromium omits `Origin` on extension GETs. For those requests the pairing key alone authorizes reads when `Sec-Fetch-Site` is absent or `none`. Keep the key private.

A connection for agent actions does not guarantee session sync. A server without the routes reports that sync is unavailable.

## What the user controls

| Setting                        | Default                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| Session sync                   | On once paired. Nothing is selected or sent until you do it.                                     |
| What                           | Sign-in sessions & cookies, open tabs, site storage. Database names are off.                     |
| Only sync to verified hardware | Off. While it is on, nothing is sent unless Tank says it runs on verified confidential hardware. |
| Workspace                      | `default`, `personal`, `work`, or any other by its Tank id, each with an optional list of sites. |
| Excluded sites                 | Banks, crypto, password managers, health and tax. Editable. Covers subdomains.                   |

**Cookie permission.** `cookies` is an optional Chrome permission. Chrome asks for it when you press **Choose sites to sync**, **Sync now** or **Bring updates back** while **Sign-in sessions & cookies** is on. Without it those buttons say what is missing, and tabs and site storage can still be synced with **Sign-in sessions & cookies** off.

**Sync now.** The first time you choose the sites. Afterwards **Sync now** sends the same ones again, and **Change sites** opens the list with them selected. Nothing is sent by itself in the background. The choice is kept per workspace in `chrome.storage.local` as site addresses only, counts for one server and one sign-in, and leaves out what you have excluded since.

**Pause one site.** The card names the site in front, with **Exclude** or **Allow** beside it. When a parent domain is excluded, as `chase.com` is for `login.chase.com`, it says so and offers no **Allow**, because that would open the other sites of that domain too.

**Synced sessions** lists what Tank has in this workspace: site, time, sending browser, and whether it was sealed with another key. **Remove** takes one site out. If the site was gone already it says so, and if another browser had synced it again under a new `id`, that one stays and the panel asks you to press again. **Clear synced sessions** takes out all of this workspace, after a question with its exact ID. After a change of the sync key, in this panel or another one, an open list is read again. Both touch Tank only: browsers stay signed in. They also work while sync is paused, and never delete from another workspace. The list asks Tank for all workspaces, to say how many sessions the others have; it shows no site of theirs. What is taken away is also forgotten as a choice, so **Sync now** does not bring it back: with **Clear** before the request, with **Remove** once Tank says that the site is gone. A site that stays in Tank stays chosen.

**Shared by the workspace.** Each workspace has one set of bundles. Another compatible browser needs both access to the workspace and the sync key to open them. You cannot address a bundle to a single device. A receipt confirms storage at the server. It does not say whether another browser received the copy.

If your settings still have an old **Where** list, press **Share with the whole workspace** once before sending sites again. This keeps your workspaces and site choices. If you already answered the workspace question, your answer stays the same.

**Damaged settings.** If the stored sync settings can't be read, or name a workspace that does not exist, sync is switched off until you pick a workspace and turn it on again. They are never replaced by the defaults.

Never synced: private windows, plain `http:` sites, Chrome's own pages, and the paired server's origins.

Limits: site storage is read and restored only through an open tab of that site, up to 512,000 characters. Partitioned (CHIPS) cookies are not included. A parent-domain cookie travels with each selected site it reaches, so excluding `accounts.example.com` does not keep `.example.com` cookies out of `mail.example.com`; exclude `example.com` for that. Applying a bundle sets cookies and storage and removes none. One ciphertext may have up to 512 KiB, which is the limit of Tank; a larger site is left out and counted. Tank keeps 64 sites in a workspace and 200 in all.

**Changes while a sync runs.** Finding, sending and applying each carry the server, the sign-in (a counter, never the credential), the workspace and the policy that the panel showed, and are refused when any of them differs from what is stored. The panel locks its sync controls until the operation ends. A change made elsewhere, such as in a second window, is noticed before each request that sends data, before every single cookie write, and before each site's page storage is restored; what is left is then not written. Page storage (`localStorage` and `sessionStorage` together) is one unit: a single script writes it inside the page, after checking there that the page still belongs to that site. A change made once that script has been sent does not stop it, so that a site is not left with half of its storage.

## Keys

The extension makes a random 256-bit sync key. Use **Sync controls → Copy sync key** to share it with another browser you trust. It is kept in `chrome.storage.local`, is not part of the settings, and is never sent to the server or offered to agents.

- Sealing key: HKDF-SHA-256 of the sync key, with a random 16-byte `salt` and `info = JSON.stringify(["tank/session-bundle/v1/seal", workspaceId])`.
- `keyId`: `sk1_` and the hex of 128 bits of HKDF-SHA-256 with an empty salt and `info = "tank/session-bundle/v1/key-id"`.
- Cipher: AES-256-GCM, random 12-byte `iv`, additional data `JSON.stringify([schema, workspaceId, origin, bundleVersion, keyId])`.
- `digest`: `sha256:` and the hex SHA-256 of `JSON.stringify([additionalData, salt, iv, ciphertext])`.

Binary fields are base64url without padding. `bundleVersion` is an integer that must grow with every new state of an origin. The extension refuses a bundle that is not newer than what it last sent or applied in full. A bundle is applied in full only when every kind of data that is switched on and present in it was put back. Chrome can't take back open tabs or database names, so a bundle with those counts as restored in part while **Open tabs** or **Database names** is on. One that was restored only in part, that waits for an open tab, or that holds nothing Chrome can take back is not used up and can be tried again; a retry sets its cookies again.

- `keyFingerprint`: the hex SHA-256 of the sync key as text (`tank-sync-1.…`), used to compare keys. A browser with another key sees that before it fetches a bundle. Up to 0.1.1 the extension hashed the 32 bytes instead. The extension recognizes both forms and sends only the text form.

**Public suffixes.** A cookie for a whole public suffix (`com`, `co.uk`, `github.io`, `pages.dev`) is left out when a site is read, and a bundle that holds one is neither sealed nor opened. The list is the Public Suffix List with its private part, from `tldts`. A cookie only for the host itself is no such cookie.

**The server can see** the origin, workspace, version, size and time of each bundle, the fingerprint and `keyId` of the key, and the label of the browser that sent it. It can't see cookies, storage, tab addresses or titles.

## Endpoint

Tank's `/v1/computer/browser-sessions`, with the bearer credential of the paired server in the `Authorization` header and nowhere else. The address must be `https:`, or `http:` on this computer, and only an origin: one with a login, path, query or fragment is refused, not shortened. Shapes: `src/contracts/tank-browser-sessions.ts`. Client: `src/implementation/tank-session-transport.ts`. An answer with an unknown, missing or contradicting field is an error.

`test/fixtures/browser-sessions.json` has sample requests and responses. The tests run locally without a server account.

| Call                                                                                   | Request                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------ |
| `list({ workspaceId?, origin? })`                                                      | `GET`                                      |
| `get(id)`                                                                              | `GET /:id`                                 |
| `put({ envelope, expectedVersion, keyFingerprint?, sourceDevice?, hardwarePosture? })` | `PUT`                                      |
| `remove(id, expectedVersion)`                                                          | `DELETE /:id?expectedVersion=N`            |
| `clear({ workspaceId })`, `clear({ all: true })`                                       | `DELETE ?workspaceId=`, `DELETE ?all=true` |

The panel uses all of them except `clear({ all: true })`. Before a removal it checks that the record is in the workspace on screen, with the version on screen. The request names that version, and Tank compares it in the removal itself. If another browser sent the site meanwhile, its copy stays, and the panel says so and shows it. Another press then removes that one. An older Tank may refuse the request or lack this check; there is no second try without a version. **Clear synced sessions** removes whatever the workspace has at that moment, also a copy that is not on screen.

**Sending** lists the workspace first, and then puts one site at a time with the `version` it saw as `expectedVersion` (`0` for a new site). On `409 browser_sessions.version_conflict` another browser was faster: its bundle stays, the site is counted, and the other sites go on. Trying again reads the new version first. A different sync key can still prevent replacement.

Before it replaces a bundle it fetches and opens it, and seals the new one with a `bundleVersion` above the old one: the largest of the clock, its own last version + 1 and the stored version + 1. So a browser whose clock is behind can't store something that the others refuse as old. A stored bundle that does not open with the sync key here is not replaced and is counted; use the same key, or remove it from Tank. Both hold while Tank keeps the record. The server can read `bundleVersion`. Deleting the bundle removes that field too. A slow clock can then produce a copy that another browser refuses as old. This is separate from the server's write precondition.

**Deleted and stored again.** The client always sends `expectedVersion`. A create uses zero and accepts a positive safe integer in reply. The server can start above 1, even for a different site, after a deletion. A replacement accepts only the next number. When a server preserves its version history, a write based on a deleted bundle conflicts with a later copy. Restoring an older backup or losing that history can reuse numbers. A previous writer could then overwrite a newer copy.

Older servers can reuse version 1 after deletion. A stale writer can then overwrite a recreated bundle. Upgrading cannot recover versions deleted before the server kept that information. Extension 0.2.0 can report an error after a successful create above version 1. The tests in `test/session-sync.test.ts` cover both server behaviors.

**Bringing back** lists the workspace and fetches one bundle at a time. Excluded sites and bundles of another key are not fetched.

**Receipts** keep the reasons apart: `tooLarge`, `conflicts`, `overLimit`, `unopened` (another key) and `interrupted` (the sync ended early, so it is not known whether Tank or Chrome has them). When a sync ends early, in either direction, the receipt has what was done until then, and the panel shows the error that ended it. That is also so when the very first site was sent and its answer never came or could not be read: `origins` is then 0, and the site counts as `interrupted`. A refusal (such as 400, 401, 403 or 409) is known by its status alone, so it leaves no such receipt even when the rest of the answer is lost. A 2xx or 5xx whose answer is lost stays uncertain. An error of the server itself (5xx) ends a sync, and is not counted against a site. An answer of Tank that is too large to read is an error of the answer, and says nothing about the size of the site.

**Trust.** With **Only sync to verified hardware** on, the extension believes what Tank says about itself; it does not check an attestation. It looks at that in the list and in every answer while it sends, and stops at the first one that no longer says it. A bundle that Tank took with that same answer can't be called back. `hardwarePosture` is what the sender says about itself, and the extension always says `local`. What keeps a session closed is the sync key, so give it only to a browser you trust.

Agents can call `session.sync.status` (on or off, workspace, last count). They can't start a sync, apply one, list sites or read the key.
