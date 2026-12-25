/**
 * Writes `test/fixtures/x69-browser-sessions.json` from Tank's own simulator, so that the extension
 * is tested against what Tank answers and not against our reading of it. Every body is checked with
 * Tank's own contract before it is written. Synthetic keys and data only.
 *
 *   node scripts/export-x69-fixtures.mjs <checkout of tank, with its dependencies installed>
 *
 * The checkout must have the pinned files. To follow a newer contract, change PINNED on purpose.
 */
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, hkdfSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PINNED = "ccefccf77b8b5d02b7381f38cd8315398290d94b";
const CONTRACT = "client/contract/src/browser-sessions.ts";
const OUT = new URL("../test/fixtures/x69-browser-sessions.json", import.meta.url);

const tank = resolve(process.argv[2] ?? "");
const git = (...args) => execFileSync("git", ["-C", tank, ...args], { encoding: "utf8" }).trim();
const changed = git("diff", "--name-only", PINNED, "--", "client/contract", "platform/host-sim");
if (changed) throw new Error(`This checkout is not at ${PINNED}:\n${changed}`);

const load = (path) => import(pathToFileURL(`${tank}/${path}`).href);
const contract = await load("client/contract/src/index.ts");
const { listenComputerSessionHost } = await load("platform/host-sim/src/index.ts");
const { APP, linkDelegateSession, setupHost } = await load(
  "platform/host-sim/test/connector-github-fixture.ts",
);

const cleanups = [];
const context = { after: (cleanup) => void cleanups.unshift(cleanup) };

// The seal, by hand after docs/SESSION-SYNC.md. It shares no code with the extension.
const ROOT = Buffer.alloc(32, 7);
const base64 = (bytes) => Buffer.from(bytes).toString("base64url");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
function envelope(origin, bundleVersion, fill, workspaceId = "work") {
  const keyId = `sk1_${Buffer.from(hkdfSync("sha256", ROOT, "", "tank/session-bundle/v1/key-id", 16)).toString("hex")}`;
  const aad = JSON.stringify(["tank/session-bundle/v1", workspaceId, origin, bundleVersion, keyId]);
  const [salt, iv] = [Buffer.alloc(16, fill), Buffer.alloc(12, fill)];
  const info = JSON.stringify(["tank/session-bundle/v1/seal", workspaceId]);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(hkdfSync("sha256", ROOT, salt, info, 32)),
    iv,
  );
  cipher.setAAD(Buffer.from(aad));
  const plain = JSON.stringify({
    schema: "tank/session-bundle/v1",
    workspaceId,
    origin,
    capturedAt: 1,
    cookies: [],
    localStorage: { theme: "dark" },
    sessionStorage: {},
  });
  const sealed = [cipher.update(plain), cipher.final(), cipher.getAuthTag()];
  const fields = [salt, iv, Buffer.concat(sealed)].map(base64);
  return {
    v: 1,
    workspaceId,
    origin,
    alg: "AES-256-GCM",
    kdf: "HKDF-SHA-256",
    saltB64: fields[0],
    ivB64: fields[1],
    ciphertextB64: fields[2],
    bundleVersion,
    keyId,
    digest: `sha256:${sha256(JSON.stringify([aad, ...fields]))}`,
  };
}
const bodyFor = (origin, bundleVersion, fill, expectedVersion) => ({
  envelope: envelope(origin, bundleVersion, fill),
  keyFingerprint: sha256(ROOT),
  sourceDevice: "Laptop",
  hardwarePosture: "local",
  expectedVersion,
});

const PATH = contract.COMPUTER_PATHS.browserSessions;
const GITHUB = "https://github.com";
const NEWS = "https://news.example";

async function ask(host, token, method, path, body, origin) {
  const response = await fetch(host.origin + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(origin ? { origin } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

try {
  const open = () =>
    listenComputerSessionHost({
      port: 0,
      allowOrigins: [],
      brain: null,
      reusables: null,
      connectors: null,
    });
  const host = await open();
  cleanups.unshift(() => host.close());
  const owner = host.issueOwnerToken().token;

  const success = {};
  const good = async (name, schema, method, path, body) => {
    const response = await ask(host, owner, method, path, body);
    if (response.status !== 200 || !contract.isWire(contract[schema])(response.body)) {
      throw new Error(`${name}: ${JSON.stringify(response)}`);
    }
    if (body && !contract.isWire(contract.BrowserSessionBundlePutBody)(body)) throw new Error(name);
    success[name] = { request: { method, path, ...(body ? { body } : {}) }, response };
    return response.body;
  };
  const errors = [];
  const bad = async (expected, response) => {
    const answer = await response;
    if (`${answer.status} ${answer.body.code}` !== expected) {
      throw new Error(`${expected}: ${JSON.stringify(answer)}`);
    }
    errors.push(answer);
  };

  const { bundle } = await good(
    "put",
    "BrowserSessionPutResult",
    "PUT",
    PATH,
    bodyFor(GITHUB, 41, 1, 0),
  );
  await good("replace", "BrowserSessionPutResult", "PUT", PATH, bodyFor(GITHUB, 42, 2, 1));
  await ask(host, owner, "PUT", PATH, bodyFor(NEWS, 7, 3, 0));
  await good("list", "BrowserSessionListResult", "GET", `${PATH}?workspaceId=work`);
  await good("get", "BrowserSessionGetResult", "GET", `${PATH}/${bundle.id}`);

  await bad(
    "409 browser_sessions.version_conflict",
    ask(host, owner, "PUT", PATH, bodyFor(GITHUB, 43, 4, 1)),
  );
  const large = bodyFor(GITHUB, 43, 4, 2);
  const tooMany = contract.MAX_BROWSER_SESSION_CIPHERTEXT_BYTES + 1;
  large.envelope.ciphertextB64 = base64(Buffer.alloc(tooMany));
  await bad("413 browser_sessions.too_large", ask(host, owner, "PUT", PATH, large));
  await bad(
    "400 browser_sessions.invalid_request",
    ask(host, owner, "PUT", PATH, { envelope: {} }),
  );
  await bad(
    "404 browser_sessions.not_found",
    ask(host, owner, "GET", `${PATH}/bsess_${"1".repeat(32)}`),
  );
  const reader = host.issueOwnerToken(["connectors.read"]).token;
  await bad("403 auth.scope_missing", ask(host, reader, "PUT", PATH, bodyFor(GITHUB, 43, 4, 2)));
  const extension = `chrome-extension://${"a".repeat(32)}`;
  await bad(
    "403 connect.origin_refused",
    ask(host, owner, "PUT", PATH, bodyFor(GITHUB, 43, 4, 2), extension),
  );
  const shared = await setupHost(context, "http://127.0.0.1:9", []);
  const app = await linkDelegateSession(
    shared.host,
    shared.head,
    shared.me.ownerSeeds,
    shared.key,
    APP,
    "App",
    ["agent.run"],
  );
  await bad(
    "403 browser_sessions.forbidden",
    ask(shared.host, app.token, "GET", PATH, undefined, APP),
  );

  await good("remove", "BrowserSessionDeleteResult", "DELETE", `${PATH}/${bundle.id}`);
  await good("clear", "BrowserSessionClearResult", "DELETE", `${PATH}?workspaceId=work`);

  for (let at = 0; at < contract.MAX_BROWSER_SESSIONS_PER_WORKSPACE; at += 1) {
    await ask(host, owner, "PUT", PATH, bodyFor(`https://s${at}.example`, 1, 5, 0));
  }
  await bad("429 browser_sessions.limit", ask(host, owner, "PUT", PATH, bodyFor(NEWS, 1, 5, 0)));

  const fixture = {
    about: "Made by scripts/export-x69-fixtures.mjs from Tank's simulator. Do not edit by hand.",
    source: {
      commit: PINNED,
      contract: CONTRACT,
      contractSha256: sha256(execFileSync("git", ["-C", tank, "show", `${PINNED}:${CONTRACT}`])),
    },
    limits: {
      ciphertextBytes: contract.MAX_BROWSER_SESSION_CIPHERTEXT_BYTES,
      total: contract.MAX_BROWSER_SESSIONS_TOTAL,
      perWorkspace: contract.MAX_BROWSER_SESSIONS_PER_WORKSPACE,
    },
    errorCodes: contract.BROWSER_SESSIONS_ERROR_CODES,
    /** Seals the envelopes below. It is 32 times the byte 7. */
    syncKey: `tank-sync-1.${base64(ROOT)}`,
    success,
    errors,
  };
  writeFileSync(OUT, `${JSON.stringify(fixture, null, 2)}\n`);
} finally {
  for (const cleanup of cleanups) await cleanup();
}
