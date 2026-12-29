import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import {
  candidatesFromTabs,
  detectExecutor,
  expandUserInput,
  interpretCredentialCheck,
  isAllowedExecutorOrigin,
  isPrivateHost,
  localCandidates,
  probeExecutor,
} from "../src/implementation/discovery.ts";
import { makeFetchLayer } from "./helpers.ts";

const BRIDGE_401 = JSON.stringify({
  error:
    "browser bridge requires an API key (Authorization: Bearer … or x-api-key); a browser session cookie is not accepted",
});

function server(routes: Record<string, Record<string, () => Response | Promise<Response>>>) {
  return makeFetchLayer(async (url) => {
    const { origin, pathname } = new URL(url);
    const handler = routes[origin];
    if (!handler) throw new Error("ECONNREFUSED");
    const hit = handler[pathname];
    if (!hit) return new Response(`Cannot GET ${pathname}`, { status: 404 });
    return hit();
  });
}

describe("discovery", () => {
  test("Executor with the browser bridge is identified", async () => {
    const layer = server({
      "http://exec:3000": {
        "/api/browser-bridge/sessions": () => new Response(BRIDGE_401, { status: 401 }),
      },
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://exec:3000").pipe(Effect.provide(layer)),
    );
    expect(probe.ok).toBe(true);
    expect(probe.verdict).toBe("executor");
  });

  test("an unrelated server on the same port is not Executor", async () => {
    const layer = server({
      "http://localhost:3000": {
        "/": () => new Response("my other app", { status: 200 }),
        "/api/health": () => new Response("OK", { status: 200 }),
      },
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://localhost:3000").pipe(Effect.provide(layer)),
    );
    expect(probe.ok).toBe(false);
    expect(probe.verdict).toBe("not-executor");
    expect(probe.error).toMatch(/Something else/);
  });

  test("an app that merely reports healthy JSON is still not Executor", async () => {
    const layer = server({
      "http://localhost:3000": {
        "/api/health": () => new Response(JSON.stringify({ status: "up" }), { status: 200 }),
      },
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://localhost:3000").pipe(Effect.provide(layer)),
    );
    expect(probe.verdict).toBe("not-executor");
  });

  test("a 401 from something that is not the bridge does not pass", async () => {
    const layer = server({
      "http://proxy:3000": {
        "/api/browser-bridge/sessions": () =>
          new Response("Authentication required", { status: 401 }),
      },
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://proxy:3000").pipe(Effect.provide(layer)),
    );
    expect(probe.verdict).toBe("not-executor");
  });

  test("Executor without the browser plugin says so, rather than 'unreachable'", async () => {
    const layer = server({
      "http://exec:3000": {
        "/api/health": () => new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
      },
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://exec:3000").pipe(Effect.provide(layer)),
    );
    expect(probe.ok).toBe(false);
    expect(probe.verdict).toBe("bridge-missing");
    expect(probe.error).toMatch(/browser control is not turned on/i);
  });

  test("Executor v2 health at /health is still Executor without browser control", async () => {
    const layer = server({
      "http://exec:4400": {
        "/health": () => new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
      },
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://exec:4400").pipe(Effect.provide(layer)),
    );
    expect(probe.verdict).toBe("bridge-missing");
  });

  test("a degraded Executor is still recognised as Executor", async () => {
    const layer = server({
      "http://exec:3000": {
        "/api/health": () => new Response(JSON.stringify({ status: "degraded" }), { status: 200 }),
      },
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://exec:3000").pipe(Effect.provide(layer)),
    );
    expect(probe.verdict).toBe("bridge-missing");
  });

  test("nothing listening reads as unreachable, not as a wrong app", async () => {
    const probe = await Effect.runPromise(
      probeExecutor("http://nobody:3000").pipe(Effect.provide(server({}))),
    );
    expect(probe.verdict).toBe("unreachable");
  });

  test("an empty address is rejected without a request", async () => {
    let calls = 0;
    const layer = makeFetchLayer(() => {
      calls += 1;
      return new Response("", { status: 200 });
    });
    const probe = await Effect.runPromise(probeExecutor("  ").pipe(Effect.provide(layer)));
    expect(probe.verdict).toBe("no-url");
    expect(calls).toBe(0);
  });

  test("autodetect skips the impostor and keeps looking", async () => {
    const layer = server({
      "http://localhost:3000": { "/": () => new Response("someone else", { status: 200 }) },
      "http://127.0.0.1:3000": {
        "/api/browser-bridge/sessions": () => new Response(BRIDGE_401, { status: 401 }),
      },
    });
    const found = await Effect.runPromise(
      detectExecutor(["http://localhost:3000", "http://127.0.0.1:3000"]).pipe(
        Effect.provide(layer),
      ),
    );
    expect(found.ok).toBe(true);
    expect(found.url).toBe("http://127.0.0.1:3000");
  });

  test("a failed autodetect reports the nearest miss, not a flat 'not found'", async () => {
    const layer = server({
      "http://localhost:3000": { "/": () => new Response("someone else", { status: 200 }) },
    });
    const found = await Effect.runPromise(
      detectExecutor(["http://localhost:3000", "http://127.0.0.1:3000"]).pipe(
        Effect.provide(layer),
      ),
    );
    expect(found.ok).toBe(false);
    expect(found.verdict).toBe("not-executor");
    expect(found.url).toBe("http://localhost:3000");
  });

  test("candidates are probed once even when the caller repeats them", async () => {
    const seen: string[] = [];
    const layer = makeFetchLayer(async (url) => {
      seen.push(url);
      throw new Error("ECONNREFUSED");
    });
    await Effect.runPromise(
      detectExecutor(["http://a:3000", "http://a:3000", " http://a:3000 "]).pipe(
        Effect.provide(layer),
      ),
    );
    expect(seen.length).toBe(1);
    expect(new Set(seen.map((url) => new URL(url).origin))).toEqual(new Set(["http://a:3000"]));
  });

  test("a bare non-loopback hostname expands to HTTPS only; loopback also tries HTTP", () => {
    const expanded = expandUserInput("workshop");
    expect(expanded[0]).toBe("https://workshop");
    expect(expanded.every((url) => url.startsWith("https://"))).toBe(true);
    expect(expanded.some((url) => url.startsWith("https://workshop:"))).toBe(true);

    const local = expandUserInput("localhost");
    expect(local).toContain("http://localhost");
  });

  test("a host:port keeps its port and only tries HTTP on loopback hosts", () => {
    expect(expandUserInput("workshop:8444")).toEqual(["https://workshop:8444"]);
    expect(expandUserInput("localhost:8444")).toEqual([
      "https://localhost:8444",
      "http://localhost:8444",
    ]);
    expect(isAllowedExecutorOrigin("https://workshop:8444")).toBe(true);
    expect(isAllowedExecutorOrigin("http://127.0.0.1:4312")).toBe(true);
    expect(isAllowedExecutorOrigin("http://[::1]:4312")).toBe(true);
    expect(isAllowedExecutorOrigin("http://workshop:8444")).toBe(false);
    expect(isAllowedExecutorOrigin("http://192.168.1.5:3000")).toBe(false);
  });

  test("a complete URL is taken as given", () => {
    expect(expandUserInput("https://box.example:9000/")).toEqual(["https://box.example:9000"]);
    expect(expandUserInput("   ")).toEqual([]);
  });

  test("private space is recognised, including the range Tailscale uses", () => {
    for (const host of [
      "localhost",
      "127.0.0.1",
      "::1",
      "[::1]",
      "10.1.2.3",
      "192.168.1.9",
      "172.20.0.4",
      "100.64.91.80",
      "100.127.255.1",
      "box.ts.net",
      "printer.local",
    ]) {
      expect(isPrivateHost(host), host).toBe(true);
    }
  });

  test("public hosts are never probed on the user's behalf", () => {
    for (const host of [
      "example.com",
      "mail.google.com",
      "8.8.8.8",
      "172.15.0.1",
      "172.32.0.1",
      "100.63.0.1",
      "100.128.0.1",
      "notts.net",
      "",
    ]) {
      expect(isPrivateHost(host), host).toBe(false);
    }
  });

  test("open tabs contribute their origins, deduped, public and non-loopback HTTP dropped", () => {
    const candidates = candidatesFromTabs([
      "https://box.ts.net:8444/default/plugins/browser-bridge",
      "https://box.ts.net:8444/default/integrations",
      "https://news.example.com/article",
      "chrome://extensions",
      "http://192.168.1.5:3000/",
      "http://127.0.0.1:4312/browsers",
      undefined,
      "not a url",
    ]);
    expect(candidates.sort()).toEqual(["http://127.0.0.1:4312", "https://box.ts.net:8444"]);
  });

  test("the caller's priority decides the winner, not whichever host is quickest", async () => {
    const layer = makeFetchLayer(async (url) => {
      if (!url.includes("/api/browser-bridge/")) return new Response("", { status: 404 });
      if (url.startsWith("https://box.ts.net")) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return new Response(BRIDGE_401, { status: 401 });
    });
    const found = await Effect.runPromise(
      detectExecutor(["https://box.ts.net:8444", "http://localhost:3000"]).pipe(
        Effect.provide(layer),
      ),
    );
    expect(found.url).toBe("https://box.ts.net:8444");
    expect(found.ms ?? 0).toBeGreaterThanOrEqual(20);
  });

  test("a sweep does not run every probe at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const layer = makeFetchLayer(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      throw new Error("ECONNREFUSED");
    });
    await Effect.runPromise(
      detectExecutor(localCandidates(), { limit: 4 }).pipe(Effect.provide(layer)),
    );
    expect(localCandidates().length).toBeGreaterThan(4);
    expect(peak).toBeLessThanOrEqual(4);
  });

  test("the local sweep starts at the v2 listen address", () => {
    const candidates = localCandidates();
    const ports = new Set(candidates.map((url) => new URL(url).port));
    expect(candidates[0]).toBe("http://127.0.0.1:4312");
    expect(ports.has("3000")).toBe(true);
  });

  test("a session list accepts the key, and an outage is not a rejected key", () => {
    expect(interpretCredentialCheck(200, JSON.stringify({ sessions: [] }))).toEqual({
      ok: true,
      invalid: false,
      status: 200,
    });
    expect(interpretCredentialCheck(401, BRIDGE_401).invalid).toBe(true);
    expect(interpretCredentialCheck(403, "").invalid).toBe(true);
    const outage = interpretCredentialCheck(
      503,
      JSON.stringify({ error: "The server could not check the credential. Try again." }),
    );
    expect(outage.ok).toBe(false);
    expect(outage.invalid).toBe(false);
    expect(interpretCredentialCheck(200, "<html></html>").ok).toBe(false);
  });

  test("headers followed by a stalled body do not hold the probe", async () => {
    const layer = makeFetchLayer(
      () =>
        new Response(
          new ReadableStream({
            pull() {
              return new Promise(() => undefined);
            },
          }),
          { status: 401 },
        ),
    );
    const probe = await Effect.runPromise(
      probeExecutor("http://stall:3000", { timeoutMs: 30 }).pipe(Effect.provide(layer)),
    );
    expect(probe.verdict).toBe("unreachable");
  });

  test("a stalled body does not hide another Executor", async () => {
    const layer = makeFetchLayer((url) => {
      if (new URL(url).origin === "http://stall:3000") {
        return new Response(
          new ReadableStream({
            pull() {
              return new Promise(() => undefined);
            },
          }),
          { status: 401 },
        );
      }
      if (url.includes("browser-bridge")) return new Response(BRIDGE_401, { status: 401 });
      throw new Error("ECONNREFUSED");
    });
    const found = await Effect.runPromise(
      detectExecutor(["http://stall:3000", "http://ok:4400"], {
        timeoutMs: 40,
        limit: 2,
      }).pipe(Effect.provide(layer)),
    );
    expect(found.ok).toBe(true);
    expect(found.url).toBe("http://ok:4400");
  });

  test("a probe that never answers is abandoned rather than hanging Detect", async () => {
    const layer = makeFetchLayer(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const probe = await Effect.runPromise(
      probeExecutor("http://silent:3000", { timeoutMs: 20 }).pipe(Effect.provide(layer)),
    );
    expect(probe.verdict).toBe("unreachable");
  });

  test("a dead address costs one request, not two", async () => {
    let calls = 0;
    const layer = makeFetchLayer(async () => {
      calls += 1;
      throw new Error("ECONNREFUSED");
    });
    const probe = await Effect.runPromise(
      probeExecutor("http://nobody:3000").pipe(Effect.provide(layer)),
    );
    expect(probe.verdict).toBe("unreachable");
    expect(calls).toBe(1);
  });

  test("the sweep stops once it has a hit, instead of draining every address", async () => {
    const probed: string[] = [];
    const layer = makeFetchLayer(async (url) => {
      const origin = new URL(url).origin;
      probed.push(origin);
      if (origin === "http://found:3000" && url.includes("browser-bridge")) {
        return new Response(BRIDGE_401, { status: 401 });
      }
      throw new Error("ECONNREFUSED");
    });
    const many = [
      "http://a:1",
      "http://found:3000",
      ...Array.from({ length: 40 }, (_, i) => `http://x${i}:1`),
    ];
    const found = await Effect.runPromise(
      detectExecutor(many, { limit: 4 }).pipe(Effect.provide(layer)),
    );
    expect(found.ok).toBe(true);
    expect(found.url).toBe("http://found:3000");
    expect(new Set(probed).size).toBeLessThanOrEqual(4);
  });

  test("a live impostor is a better explanation than a silent address", async () => {
    const layer = server({
      "http://busy:3000": { "/": () => new Response("someone else", { status: 200 }) },
    });
    const found = await Effect.runPromise(
      detectExecutor(["http://silent:1", "http://busy:3000"]).pipe(Effect.provide(layer)),
    );
    expect(found.verdict).toBe("not-executor");
    expect(found.url).toBe("http://busy:3000");
  });
});
