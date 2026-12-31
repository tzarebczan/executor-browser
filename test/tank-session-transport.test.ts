import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TransportError } from "../src/contracts/errors.ts";
import {
  SESSION_BUNDLE_SCHEMA,
  type SessionBundle,
  type SessionSyncError,
} from "../src/contracts/session-sync.ts";
import {
  envelopeOfSealed,
  sealedOfEnvelope,
  sourceDeviceLabel,
  type TankSessionPut,
} from "../src/contracts/tank-browser-sessions.ts";
import {
  createSyncKey,
  openSessionBundle,
  sealSessionBundle,
  syncKeyFingerprint,
} from "../src/implementation/session-seal.ts";
import {
  makeTankSessionTransport,
  type TankSessionTransport,
} from "../src/implementation/tank-session-transport.ts";
import { FakeTank, TANK_PATH, fingerprintOf, type TankRequest } from "./tank-fake.ts";

const TOKEN = "tks_session-token-canary";
const COOKIE = "cookie-canary";

let tank: FakeTank;
let server: Server;
let address: string;
let requests: TankRequest[];
/** Replaces the whole answer. */
let reply: { status: number; body: string; headers?: Record<string, string> } | null;

beforeEach(async () => {
  tank = new FakeTank({ token: TOKEN });
  requests = [];
  reply = null;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      };
      requests.push(request);
      const answer = reply ?? tank.handle(request);
      const headers = { "content-type": "application/json", ...reply?.headers };
      res.writeHead(answer.status, headers);
      res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

const liveFetch = (input: string, init?: RequestInit) =>
  Effect.tryPromise({
    try: () => fetch(input, init),
    catch: (error) => new TransportError({ message: String(error) }),
  });
const call = <A>(
  use: (transport: TankSessionTransport) => Effect.Effect<A, SessionSyncError>,
  at: { address?: string; token?: string } = {},
): Promise<A> =>
  Effect.runPromise(
    makeTankSessionTransport(liveFetch, { address, token: TOKEN, ...at }).pipe(Effect.flatMap(use)),
  );
const failure = (promise: Promise<unknown>): Promise<SessionSyncError> =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: SessionSyncError) => error,
  );

const key = createSyncKey();
const bundleOf = (origin: string, workspaceId: string): SessionBundle => ({
  schema: SESSION_BUNDLE_SCHEMA,
  workspaceId,
  origin,
  capturedAt: 1,
  cookies: [],
  localStorage: { token: COOKIE },
  sessionStorage: {},
});
const input = async (
  origin = "https://github.com",
  workspaceId = "work",
  more: Partial<TankSessionPut> = {},
): Promise<TankSessionPut> => ({
  envelope: envelopeOfSealed(await sealSessionBundle(key, bundleOf(origin, workspaceId), 41)),
  expectedVersion: 0,
  ...more,
});

describe("Tank's browser sessions over HTTP", () => {
  test("a sealed bundle goes there with all of its fields, and opens again", async () => {
    const sender = {
      keyFingerprint: await syncKeyFingerprint(key),
      sourceDevice: "Laptop",
      hardwarePosture: "local",
    } as const;
    expect(sender.keyFingerprint).toBe(fingerprintOf(key));
    const sent = await input(undefined, undefined, { ...sender, expectedVersion: 0 });
    const { bundle, simulated } = await call((sessions) => sessions.put(sent));
    expect(simulated).toBe(true);
    expect(bundle).toMatchObject({ version: 1, origin: "https://github.com", ...sender });
    expect(bundle).not.toHaveProperty("envelope");
    expect(JSON.parse(requests[0]!.body)).toEqual(sent);
    expect(Object.keys(sent.envelope)).toEqual(
      expect.arrayContaining(["bundleVersion", "keyId", "digest"]),
    );

    const got = await call((sessions) => sessions.get(bundle.id));
    expect(got.bundle).toEqual({ ...bundle, envelope: sent.envelope });
    const opened = await openSessionBundle(key, sealedOfEnvelope(got.bundle.envelope)!, "work");
    expect(opened.localStorage).toEqual({ token: COOKIE });
  });

  test("a stored version is replaced only by one that names it", async () => {
    const put = async (more: Partial<TankSessionPut>) => {
      const body = await input(undefined, undefined, more);
      return call((sessions) => sessions.put(body));
    };
    const first = await put({ expectedVersion: 0 });
    const stored = tank.sealed();
    for (const expectedVersion of [0, 2]) {
      const error = await failure(put({ expectedVersion }));
      expect(error).toMatchObject({ code: "conflict" });
      expect(tank.sealed()).toEqual(stored);
    }
    expect((await put({ expectedVersion: 1 })).bundle).toMatchObject({
      id: first.bundle.id,
      version: 2,
    });
    // Stored again after a delete, it starts above what was deleted.
    await call((sessions) => sessions.remove(first.bundle.id, 2));
    expect(await failure(put({ expectedVersion: 2 }))).toMatchObject({ code: "conflict" });
    const again = await put({ expectedVersion: 0 });
    expect(again.bundle.version).toBe(3);
    expect(again.bundle.id).not.toBe(first.bundle.id);
    expect((await put({ expectedVersion: 3 })).bundle.version).toBe(4);
    // A 409 of something else is no version conflict.
    reply = { status: 409, body: "{}" };
    expect((await failure(put({}))).code).toBe("failed");
  });

  test("lists, removes and clears, each on its exact route", async () => {
    for (const [origin, workspaceId] of [
      ["https://github.com", "work"],
      ["https://news.example", "work"],
      ["https://github.com", "personal"],
    ] as const) {
      const body = await input(origin, workspaceId);
      await call((sessions) => sessions.put(body));
    }
    requests = [];
    const list = (filter?: Parameters<TankSessionTransport["list"]>[0]) =>
      call((sessions) => sessions.list(filter));
    expect(await list()).toMatchObject({ count: 3, limit: 200 });
    expect((await list({ workspaceId: "work" })).count).toBe(2);
    expect((await list({ origin: "https://github.com" })).count).toBe(2);
    const both = await list({ workspaceId: "work", origin: "https://github.com" });
    expect(both.count).toBe(1);

    const { id, version } = both.bundles[0]!;
    const remove = (expected: number) => call((sessions) => sessions.remove(id, expected));
    // Only the version that is stored goes; Tank says so, and nothing is taken away.
    expect((await failure(remove(version + 1))).code).toBe("conflict");
    expect(await remove(version)).toMatchObject({ deleted: true, id });
    expect((await failure(remove(version))).code).toBe("not_found");
    expect((await failure(call((sessions) => sessions.get(id)))).code).toBe("not_found");
    const work = await call((sessions) => sessions.clear({ workspaceId: "work" }));
    expect(work.deletedCount).toBe(1);
    expect((await call((sessions) => sessions.clear({ all: true }))).deletedCount).toBe(1);

    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET ${TANK_PATH}`,
      `GET ${TANK_PATH}?workspaceId=work`,
      `GET ${TANK_PATH}?origin=https%3A%2F%2Fgithub.com`,
      `GET ${TANK_PATH}?workspaceId=work&origin=https%3A%2F%2Fgithub.com`,
      `DELETE ${TANK_PATH}/${id}?expectedVersion=${version + 1}`,
      `DELETE ${TANK_PATH}/${id}?expectedVersion=${version}`,
      `DELETE ${TANK_PATH}/${id}?expectedVersion=${version}`,
      `GET ${TANK_PATH}/${id}`,
      `DELETE ${TANK_PATH}?workspaceId=work`,
      `DELETE ${TANK_PATH}?all=true`,
    ]);
  });

  test("the token is only ever in its header, and nothing is logged", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const sent = await input();
    const { bundle } = await call((sessions) => sessions.put(sent));
    await call((sessions) => sessions.list({ workspaceId: "work" }));
    await call((sessions) => sessions.get(bundle.id));
    await call((sessions) => sessions.remove(bundle.id, bundle.version));
    await call((sessions) => sessions.clear({ workspaceId: "work" }));
    await call((sessions) => sessions.clear({ all: true }));
    expect(requests.map(({ method }) => method).join()).toBe("PUT,GET,GET,DELETE,DELETE,DELETE");
    for (const { url, headers, body } of requests) {
      expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
      const { authorization: _authorization, ...others } = headers;
      const rest = JSON.stringify([url, others, body]);
      for (const secret of [TOKEN, COOKIE, key]) expect(rest).not.toContain(secret);
    }
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  test("an exception that quotes the token is not passed on, by any call", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const canary = `socket hang up, authorization: Bearer ${TOKEN}`;
    const sent = await input();
    const id = `bsess_${"1".repeat(32)}`;
    const uses: ReadonlyArray<
      (sessions: TankSessionTransport) => Effect.Effect<unknown, SessionSyncError>
    > = [
      (sessions) => sessions.list(),
      (sessions) => sessions.get(id),
      (sessions) => sessions.put(sent),
      (sessions) => sessions.remove(id, 1),
      (sessions) => sessions.clear({ all: true }),
    ];
    const broken = () =>
      new Response(
        new ReadableStream<Uint8Array>({ pull: (stream) => stream.error(new Error(canary)) }),
      );
    for (const fetch of [
      () => Effect.fail(new TransportError({ message: canary })),
      // The headers arrive, and the body breaks.
      () => Effect.sync(broken),
      () => Effect.sync(() => Response.json({ code: canary, message: canary }, { status: 500 })),
      () => Effect.sync(() => Response.json({ error: canary })),
    ]) {
      for (const use of uses) {
        const made = makeTankSessionTransport(fetch, { address, token: TOKEN });
        const error = await failure(Effect.runPromise(made.pipe(Effect.flatMap(use))));
        expect(error._tag).toBe("SessionSyncError");
        const said = [String(error), error.stack, inspect(error, { depth: 9 })].join();
        expect(said).not.toContain(TOKEN);
      }
    }
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  test("an input that is not exact is never sent", async () => {
    const good = await input();
    const { digest: _digest, ...noDigest } = good.envelope;
    const envelope = (patch: object) => ({
      envelope: { ...good.envelope, ...patch },
      expectedVersion: 0,
    });
    const puts: unknown[] = [
      { envelope: noDigest, expectedVersion: 0 },
      { envelope: good.envelope },
      { ...good, syncKey: key },
      envelope({ cookies: [] }),
      envelope({ origin: "https://github.com/" }),
      envelope({ ivB64: "AAAA" }),
      envelope({ ciphertextB64: randomBytes(512 * 1024 + 1).toString("base64url") }),
      { ...good, keyFingerprint: "C".repeat(64) },
      { ...good, sourceDevice: "a\u202eb" },
      { ...good, hardwarePosture: "attested" },
      { ...good, expectedVersion: -1 },
      null,
    ];
    for (const given of puts) {
      const error = await failure(call((sessions) => sessions.put(given as TankSessionPut)));
      expect(error.code).toBe("invalid");
      expect(error.message.length).toBeLessThan(80);
    }
    const inherited = Object.create({ all: true }) as { all: true };
    const clears: unknown[] = [{}, undefined, null, { all: false }, { workspaceId: "" }, inherited];
    for (const given of [...clears, { all: true, workspaceId: "work" }]) {
      const error = await failure(call((sessions) => sessions.clear(given as { all: true })));
      expect(error.code).toBe("invalid");
    }
    for (const id of ["", "bsess_1", "../session", `bsess_${"a".repeat(32)}?all=true`]) {
      expect((await failure(call((sessions) => sessions.get(id)))).code).toBe("invalid");
      expect((await failure(call((sessions) => sessions.remove(id, 1)))).code).toBe("invalid");
    }
    for (const version of [0, -1, 1.5, Number.NaN, 2 ** 53, undefined, "1&all=true"]) {
      const remove = call((sessions) =>
        sessions.remove(`bsess_${"a".repeat(32)}`, version as number),
      );
      expect((await failure(remove)).code).toBe("invalid");
    }
    const list = call((sessions) => sessions.list({ workspaceId: "a b" }));
    expect((await failure(list)).code).toBe("invalid");
    expect(requests).toEqual([]);
  });

  test("goes only to https or this computer, and only with a token", async () => {
    const list = (at: { address?: string; token?: string }) =>
      failure(call((sessions) => sessions.list(), at));
    for (const bad of [
      "",
      "tank.example",
      "http://tank.example",
      "http://127.0.0.1.evil.example",
      "ftp://127.0.0.1",
      "https://user:pass@tank.example",
      "https://user@tank.example",
      // Nothing is cut off: Tank may be under that path, and not at the root.
      `${address}/tank`,
      `${address}/tank/`,
      `${address}//`,
      `${address}/?`,
      `${address}?x=y`,
      `${address}/#`,
      `${address}#z`,
      `${address}/x?y#z`,
      // `new URL` makes the root of each of these.
      `${address}/.`,
      `${address}/..`,
      `${address}/tank/..`,
      `${address}/%2e`,
      `${address}/tank/%2e%2e`,
      `${address}\\`,
      `${address}/\n.`,
      address.replace("//", ""),
      address.replace("//", "///"),
      address.replace("//", "//@"),
    ]) {
      expect((await list({ address: bad })).code, bad).toBe("not_connected");
    }
    for (const token of ["", "a b", "a\r\nx: y", "\u20ac"]) {
      const error = await list({ token });
      expect(error.code).toBe("not_connected");
      if (token) expect(error.message).not.toContain(token);
    }
    expect(requests).toEqual([]);
    const local = address.replace("127.0.0.1", "localhost");
    expect(await call((sessions) => sessions.list(), { address: ` ${address}/ ` })).toBeTruthy();
    expect(requests[0]!.url).toBe(TANK_PATH);
    const seen: string[] = [];
    await Effect.runPromise(
      makeTankSessionTransport(
        (url) => {
          seen.push(url);
          return Effect.fail(new TransportError({ message: "offline" }));
        },
        { address: local, token: TOKEN },
      ).pipe(
        Effect.flatMap((sessions) => sessions.list()),
        Effect.ignore,
      ),
    );
    expect(seen).toEqual([local + TANK_PATH]);
  });

  test("each refusal has its own code and never the server's words", async () => {
    const list = () => failure(call((sessions) => sessions.list()));
    expect((await failure(call((sessions) => sessions.list(), { token: "other" }))).code).toBe(
      "not_connected",
    );
    const cases: ReadonlyArray<readonly [number, string, string]> = [
      [400, "browser_sessions.invalid_request", "failed"],
      [401, "session.expired", "not_connected"],
      [403, "browser_sessions.forbidden", "forbidden"],
      [403, "connect.origin_refused", "forbidden"],
      [404, "browser_sessions.not_found", "not_found"],
      [404, "not_found", "unsupported"],
      [405, "", "unsupported"],
      [409, "browser_sessions.version_conflict", "conflict"],
      [413, "browser_sessions.too_large", "too_large"],
      [429, "browser_sessions.limit", "limit"],
      [429, "rate_limited", "failed"],
      [500, "", "store_unavailable"],
      [502, "", "store_unavailable"],
      [503, "browser_sessions.store_unavailable", "store_unavailable"],
    ];
    for (const [status, code, expected] of cases) {
      reply = { status, body: JSON.stringify({ code, message: `leak ${COOKIE}` }) };
      const error = await list();
      expect(error.code, `${status} ${code}`).toBe(expected);
      expect(JSON.stringify(error)).not.toContain(COOKIE);
      expect(JSON.stringify(error)).not.toContain(TOKEN);
    }
    reply = { status: 404, body: "<html>" };
    expect((await list()).code).toBe("unsupported");
    // The words of a failed removal are about removing, and an older Tank is named as the reason.
    const remove = () => failure(call((s) => s.remove(`bsess_${"1".repeat(32)}`, 1)));
    for (const [status, code] of cases) {
      // Only a send meets the limit.
      if (code === "browser_sessions.limit") continue;
      reply = { status, body: JSON.stringify({ code }) };
      const { message } = await remove();
      expect(message, `${status} ${code}`).not.toMatch(/sync/i);
      const older = [400, 405].includes(status) || code === "not_found";
      expect(message === "This Tank can't remove one site yet. Update Tank, then try again.").toBe(
        older,
      );
    }
    reply = { status: 302, body: "", headers: { location: "https://evil.example/" } };
    expect((await list()).code).toBe("unreachable");
  });

  test("a refusal whose body breaks off or never ends is still that refusal", async () => {
    const sent = await input();
    const cases: ReadonlyArray<readonly [number, string]> = [
      [400, "failed"],
      [401, "not_connected"],
      [403, "forbidden"],
      [404, "unsupported"],
      [405, "unsupported"],
      [409, "failed"],
      [413, "too_large"],
      [415, "failed"],
      [422, "failed"],
      [429, "failed"],
      // Tank may have stored it all the same.
      [200, "unreachable"],
      [500, "unreachable"],
      [502, "unreachable"],
      [503, "unreachable"],
    ];
    const start = new TextEncoder().encode('{"code":"browser_');
    const breaks = () => {
      let pulls = 0;
      return new ReadableStream<Uint8Array>({
        pull: (stream) =>
          (pulls += 1) === 1 ? stream.enqueue(start) : stream.error(new Error(COOKIE)),
      });
    };
    const stalls = () =>
      new ReadableStream<Uint8Array>({ start: (stream) => stream.enqueue(start) });
    vi.useFakeTimers();
    try {
      for (const [status, expected] of cases) {
        for (const body of [breaks, stalls]) {
          const answer = () => Effect.sync(() => new Response(body(), { status }));
          const put = failure(
            Effect.runPromise(
              makeTankSessionTransport(answer, { address, token: TOKEN }).pipe(
                Effect.flatMap((sessions) => sessions.put(sent)),
              ),
            ),
          );
          await vi.advanceTimersByTimeAsync(30_000);
          const error = await put;
          expect(error.code, `${status} ${body.name}`).toBe(expected);
          expect(JSON.stringify(error)).not.toContain(COOKIE);
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test("a create may start above one, but a replacement must advance exactly once", async () => {
    const sent = await input();
    const { bundle, ...posture } = await call((sessions) => sessions.put(sent));
    const put = (expectedVersion: number, version: number) => {
      reply = { status: 200, body: JSON.stringify({ ...posture, bundle: { ...bundle, version } }) };
      return call((sessions) => sessions.put({ ...sent, expectedVersion }));
    };
    expect((await put(0, 7)).bundle.version).toBe(7);
    expect((await put(7, 8)).bundle.version).toBe(8);
    for (const version of [6, 7, 9]) {
      expect((await failure(put(7, version))).code).toBe("invalid_response");
    }
    for (const version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await failure(put(0, version))).code).toBe("invalid_response");
    }
  });

  test("an answer that is not exactly right is refused", async () => {
    const sent = await input(undefined, undefined, { expectedVersion: 0 });
    const { bundle, ...posture } = await call((sessions) => sessions.put(sent));
    const get = () => call((sessions) => sessions.get(bundle.id));
    const good = await get();
    const list = () => call((sessions) => sessions.list({ workspaceId: "work" }));
    const answerWith = (body: unknown) => {
      reply = { status: 200, body: JSON.stringify(body) };
    };
    const lying = { ...posture, verified: true };
    const other = { ...bundle, workspaceId: "other" };
    for (const body of [
      {},
      { bundles: [], count: 0, limit: 200 },
      { ...posture, bundles: [], count: 1, limit: 200 },
      { ...posture, bundles: [], count: 0, limit: 200, extra: 1 },
      { ...lying, bundles: [], count: 0, limit: 200 },
      { ...posture, bundles: [other], count: 1, limit: 200 },
    ]) {
      answerWith(body);
      expect((await failure(list())).code, JSON.stringify(body)).toBe("invalid_response");
    }
    for (const patch of [
      { id: `bsess_${"0".repeat(32)}` },
      { byteLength: 17 },
      { version: 0 },
      { updatedAt: 0 },
      { origin: "https://evil.example" },
    ]) {
      answerWith({ ...posture, bundle: { ...good.bundle, ...patch } });
      expect((await failure(get())).code, JSON.stringify(patch)).toBe("invalid_response");
    }
    for (const patch of [{ sourceDevice: "Other" }, { byteLength: 17 }]) {
      answerWith({ ...posture, bundle: { ...bundle, ...patch } });
      const error = await failure(call((sessions) => sessions.put(sent)));
      expect(error.code, JSON.stringify(patch)).toBe("invalid_response");
    }
    reply = { status: 200, body: "x".repeat(600_000) };
    expect((await failure(list())).code).toBe("invalid_response");
    const put = failure(call((sessions) => sessions.put(sent)));
    expect((await put).code).toBe("invalid_response");
  });

  test("a server that is gone is unreachable", async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    const error = await failure(call((sessions) => sessions.list()));
    expect(error.code).toBe("unreachable");
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    server.listen(0);
  });
});

test("a device label is one that Tank takes", () => {
  expect(sourceDeviceLabel("  Work \u202elaptop\n ")).toBe("Work laptop");
  expect(sourceDeviceLabel("\u0000 ")).toBeNull();
  expect(sourceDeviceLabel("a\ud800b")).toBe("ab");
  expect(sourceDeviceLabel("a".repeat(63) + "\u{1f600}")).toBe("a".repeat(63));
});
