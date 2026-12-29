import { Effect, Option } from "effect";
import { describe, expect, test } from "vitest";
import type { SessionSyncError } from "../src/contracts/session-sync.ts";
import {
  BROWSER_SESSIONS_PATH,
  MAX_CIPHERTEXT_BYTES,
  MAX_TANK_BUNDLES,
  decodeTank,
  sealedOfEnvelope,
  type TankSessionPut,
} from "../src/contracts/tank-browser-sessions.ts";
import { openSessionBundle, syncKeyFingerprints } from "../src/implementation/session-seal.ts";
import {
  makeTankSessionTransport,
  type TankSessionTransport,
} from "../src/implementation/tank-session-transport.ts";
import fixtures from "./fixtures/x69-browser-sessions.json" with { type: "json" };
import { FakeTank } from "./tank-fake.ts";

/** What Tank's own simulator answered at the pinned commit. See scripts/export-x69-fixtures.mjs. */
const { success, errors, limits } = fixtures;
const HOST = "https://tank.example";
const TOKEN = "token";

type Use<A> = (sessions: TankSessionTransport) => Effect.Effect<A, SessionSyncError>;

/** Gives one recorded answer, and keeps what was asked for it. */
function replay<A>(response: { readonly status: number; readonly body: unknown }, use: Use<A>) {
  const asked: Array<{ method: string; path: string; body?: unknown }> = [];
  const answer = makeTankSessionTransport(
    (url, init) => {
      const body = init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) };
      asked.push({ method: init?.method ?? "", path: url.slice(HOST.length), ...body });
      return Effect.succeed(Response.json(response.body, { status: response.status }));
    },
    { address: HOST, token: TOKEN },
  ).pipe(Effect.flatMap(use));
  return { asked, answer };
}

const { id } = success.get.response.body.bundle;
const uses: Record<keyof typeof success, Use<unknown>> = {
  put: (sessions) => sessions.put(success.put.request.body as TankSessionPut),
  replace: (sessions) => sessions.put(success.replace.request.body as TankSessionPut),
  list: (sessions) => sessions.list({ workspaceId: "work" }),
  get: (sessions) => sessions.get(id),
  remove: (sessions) => sessions.remove(id),
  clear: (sessions) => sessions.clear({ workspaceId: "work" }),
};

describe(`Tank's X69 contract at ${fixtures.source.commit.slice(0, 8)}`, () => {
  test.each(Object.keys(uses) as Array<keyof typeof success>)(
    "%s asks what Tank took, and takes what Tank answered",
    async (name) => {
      const { request, response } = success[name];
      const { asked, answer } = replay(response, uses[name]);
      expect(await Effect.runPromise(answer)).toEqual(response.body);
      expect(asked).toEqual([request]);
    },
  );

  test("each recorded refusal has its code here", async () => {
    const expected: Record<string, string> = {
      "409 browser_sessions.version_conflict": "conflict",
      "413 browser_sessions.too_large": "too_large",
      "400 browser_sessions.invalid_request": "failed",
      "404 browser_sessions.not_found": "not_found",
      "403 auth.scope_missing": "forbidden",
      "403 connect.origin_refused": "forbidden",
      "403 browser_sessions.forbidden": "forbidden",
      "429 browser_sessions.limit": "limit",
    };
    const names = errors.map(({ status, body }) => `${status} ${body.code}`);
    expect(names.sort()).toEqual(Object.keys(expected).sort());
    for (const refusal of errors) {
      const { answer } = replay(refusal, uses.put);
      const error = await Effect.runPromise(Effect.flip(answer));
      expect(error.code).toBe(expected[`${refusal.status} ${refusal.body.code}`]);
      if ("message" in refusal.body) expect(error.message).not.toContain(refusal.body.message);
    }
  });

  test("a bundle sealed by hand after the contract opens here", async () => {
    const { envelope, keyFingerprint } = success.get.response.body.bundle;
    expect(await syncKeyFingerprints(fixtures.syncKey)).toContain(keyFingerprint);
    const answer = Option.getOrThrow(decodeTank.getAnswer(success.get.response.body));
    expect(answer.bundle.envelope).toEqual(envelope);
    const sealed = sealedOfEnvelope(answer.bundle.envelope)!;
    const bundle = await openSessionBundle(fixtures.syncKey, sealed, "work");
    expect(bundle).toMatchObject({ origin: envelope.origin, localStorage: { theme: "dark" } });
  });

  test("the limits and the path are Tank's", () => {
    expect(MAX_CIPHERTEXT_BYTES).toBe(limits.ciphertextBytes);
    expect(MAX_TANK_BUNDLES).toBe(limits.total);
    expect(success.put.request.path).toBe(BROWSER_SESSIONS_PATH);
    const fake = new FakeTank();
    expect([fake.total, fake.perWorkspace]).toEqual([limits.total, limits.perWorkspace]);
  });

  test("the fake Tank of the other tests answers in the same shapes", () => {
    const fake = new FakeTank({ token: TOKEN });
    const shape = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.slice(0, 1).map(shape)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, item]) => [key, shape(item)]),
            )
          : typeof value;
    const ask = (method: string, path: string, body?: unknown) =>
      fake.handle({
        method,
        url: path,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: body === undefined ? "" : JSON.stringify(body),
      });
    for (const name of ["put", "replace", "list", "get", "remove", "clear"] as const) {
      const { request, response } = success[name];
      const path = request.path.replace(id, fake.records()[0]?.id ?? id);
      const answer = ask(request.method, path, "body" in request ? request.body : undefined);
      expect(answer.status, name).toBe(response.status);
      expect(shape(answer.body), name).toEqual(shape(response.body));
    }
    const { request } = success.replace;
    const conflict = ask("PUT", request.path, request.body);
    const recorded = errors.find(({ status }) => status === 409)!;
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe(recorded.body.code);
    expect(shape(conflict.body)).toEqual(shape(recorded.body));
  });
});
