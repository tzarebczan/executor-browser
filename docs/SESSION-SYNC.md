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

**Cookie permission.** `cookies` is an optional Chrome permission. Chrome asks for it when you press **Choose sites to sync**, **Sync now**, **Bring updates back** or **Bring back** while **Sign-in sessions & cookies** is on. Without it those buttons say what is missing, and tabs and site storage can still be synced with **Sign-in sessions & cookies** off.

**Sync now.** The first time you choose the sites. Afterwards **Sync now** sends the same ones again, and **Change sites** opens the list with them selected. Nothing is sent by itself in the background. The choice is kept per workspace in `chrome.storage.local` as site addresses only, counts for one server and one sign-in, and leaves out what you have excluded since. If a site was taken out of it, here or in another window, since the review on screen was opened, nothing is sent. A list, a copied sync key or a send that failed changes nothing about it. The choice is saved before Tank is asked anything. With that the review is over, also when the send then fails, and **Sync now** sends the same sites. If the send ends before the choice is saved, the review stays open with what you picked. After each send that fails or leaves out a site, the list is read again.

**Pause one site.** The card names the site in front, with **Exclude** or **Allow** beside it. When a parent domain is excluded, as `chase.com` is for `login.chase.com`, it says so and offers no **Allow**, because that would open the other sites of that domain too.

**Synced sessions** lists what Tank has in this workspace: site, time, sending browser, and whether it was sealed with another key. **Remove** takes one site out. If the site was gone already it says so, and if another browser had synced it again meanwhile, that one stays and the panel shows it. **Bring back** puts one site from the list into Chrome, after a question that names the browser and the time of the copy. **Clear synced sessions** takes out all of this workspace, after a question with its exact ID. After a change of the sync key, in this panel or another one, an open list is read again. **Remove** and **Clear synced sessions** touch Tank only: browsers stay signed in. They also work while sync is paused, and never delete from another workspace. **Bring back** writes to Chrome, so it needs sync to be on. The list asks Tank for all workspaces, to say how many sessions the others have; it shows no site of theirs. What is taken away is also forgotten as a choice, so **Sync now** does not bring it back. That happens before the request, so it also holds when no answer comes. The list then shows whether the site is still in Tank.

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

Binary fields are base64url without padding. `bundleVersion` is the version that Tank gives the bundle: the one it replaces, plus 1. So no clock counts. A new site says 1, and Tank may start it higher. The extension refuses a bundle whose own version is neither 1 nor the one that Tank shows. `browserId` is a random id of the browser, sealed inside the bundle, so that a browser knows its own copy again. Tank never sees it.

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

A stored bundle of another sync key, told by its fingerprint, is not replaced and is counted; use the same key, or remove it from Tank. The extension does not fetch the bundle that it replaces. Every version of the extension has sent the fingerprint. A bundle without one is replaced like one of the same key.

Before a send, the extension remembers the version that it replaces. You chose the session of this browser, so the other one is not offered here later, even if the send never arrives.

**No clear answer.** When a request about one site gets no answer, or one that can't be read, the extension never guesses. It asks Tank for the list. If Tank answers, the site is counted as not confirmed and the other sites go on. If Tank does not answer either, the sync ends. The next **Sync now** reads the version anew and sends the site again.

**Deleted and stored again.** The client always sends `expectedVersion`. A create uses zero and accepts a positive safe integer in reply. The server can start above 1, even for a different site, after a deletion. A replacement accepts only the next number. When a server preserves its version history, a write based on a deleted bundle conflicts with a later copy. Restoring an older backup or losing that history can reuse numbers. A previous writer could then overwrite a newer copy.

Older servers can reuse version 1 after deletion. A stale writer can then overwrite a recreated bundle. Upgrading cannot recover versions deleted before the server kept that information. Extension 0.2.0 can report an error after a successful create above version 1. The tests in `test/session-sync.test.ts` cover both server behaviors.

**Bringing updates back** lists the workspace and fetches one bundle at a time. Excluded sites, bundles of another key, and versions that this browser already took, replaced or passed over are not fetched. Its own copies are passed over. The version is remembered before the first write to Chrome, so a bundle that came back only in part, or not at all because Chrome refused it or ended the extension, is not offered again by itself: you may have signed in anew since. The panel then says **Press Bring back in the list**, and opens it, also when something else went wrong first. **Bring back** in the list takes any copy again, also one of this browser. Chrome can't take back open tabs or database names, so a bundle with those counts as restored in part while **Open tabs** or **Database names** is on. One that waits for an open tab, or that holds nothing Chrome can take back, is not used up.

**What a browser remembers** is one item in `chrome.storage.local`, `sessionSyncHistory`: its id, the versions per server, workspace and sign-in, where it read its last list, and the chosen sites. It is made together with the sync key. With a key and no history, the history was lost, which is also so after an update from an earlier version. Then everything that the first list has counts as known, and nothing of it comes back by itself. The next **Bring updates back** that has nothing else to do says so once and shows the list, whatever read that first list. The sites have to be chosen once more. Known: it is also said when this browser has since sent every one of these sites itself.

The same is so for the first list after each change of the server address, the workspace or the sign-in to Tank, also where the browser has been before. What it remembers is only up to date where it was last: it may have taken, sent or signed in since, and Tank gives no id of its own, so one Tank under a second address can't be told from another Tank. The price is that what other browsers sent in the meantime has to be fetched with **Bring back**. Two spellings of one address, such as with a slash at the end, are one.

Seven rules hold in every order of events that `test/session-laws.ts` tries, with moves between addresses, workspaces and accounts, lost, late and doubled requests, a storage or cookie that Chrome refuses, and a worker that it ends: a browser never gets its own copy back without **Bring back**; nothing is written to Chrome that is not allowed at that moment, and **Bring back** writes the copy that was on screen or none; a newer copy is never removed from Tank without having been on screen, other than by **Clear synced sessions**; one site in doubt never stops the others; **Bring updates back** never puts a copy over a sign-in here that is newer than what this browser last took or sent, unless the copy is newer than that too; a site that was taken out of the choice is not sent until it is chosen again; "nothing newer" is never said before what a first list passed over was said. Two operations at once and the storage of pages are not part of these orders.

**Receipts** keep the first failure's own words in `reason`, a fixed sentence without a site or a value, and keep the kinds apart: `tooLarge`, `conflicts`, `overLimit`, `unopened` (another key) and `interrupted` (not confirmed, or not reached because the sync ended early). When a sync ends early, in either direction, the receipt has what was done until then, and the panel shows the error that ended it. That is also so when the very first site was sent and its answer never came: `origins` is then 0. An answer of Tank that is too large to read is an error of the answer, and says nothing about the size of the site.

**Trust.** With **Only sync to verified hardware** on, the extension believes what Tank says about itself; it does not check an attestation. It looks at that in the list and in every answer while it sends, and stops at the first one that no longer says it. A bundle that Tank took with that same answer can't be called back. `hardwarePosture` is what the sender says about itself, and the extension always says `local`. What keeps a session closed is the sync key, so give it only to a browser you trust.

Agents can call `session.sync.status` (on or off, workspace, last count). They can't start a sync, apply one, list sites or read the key.
