import { Clock, Duration, Effect, Option } from "effect";
import {
  BRIDGE_PROBE_PATH,
  type CredentialCheckResult,
  type DetectResult,
  type ProbeResult,
} from "../contracts/protocol.ts";
import { HttpFetch } from "../contracts/services.ts";
import { isLoopbackHost } from "./access-policy.ts";

export const LOCAL_PORTS = [4312, 3000, 3001, 4788, 5173, 8080, 8443, 8444] as const;
const LOCAL_HOSTS = ["127.0.0.1", "localhost"] as const;
const PROBE_TIMEOUT_MS = 2500;
const POOL = 6;

export function parseBridgeError(body = ""): {
  readonly code?: string | undefined;
  readonly error?: string | undefined;
} {
  if (!body) return {};
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed !== null && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      return {
        code: typeof record.code === "string" ? record.code : undefined,
        error: typeof record.error === "string" ? record.error : undefined,
      };
    }
  } catch {
    return {};
  }
  return {};
}

export function interpretCredentialCheck(status: number, body = ""): CredentialCheckResult {
  if (status === 403) {
    const { code, error } = parseBridgeError(body);
    if (code === "limited_grant") {
      return {
        ok: false,
        invalid: true,
        error:
          "This sign-in only allows selected apps. Approve All apps on Executor, or use an API key.",
        status,
      };
    }
    if (code === "forbidden") {
      return {
        ok: false,
        invalid: true,
        error: error || "This account does not have access to this organization's browser channel.",
        status,
      };
    }
    return { ok: false, invalid: true, error: error || "Access refused (403)", status };
  }
  if (status === 401) {
    return { ok: false, invalid: true, error: "Invalid API key (401/403)", status };
  }
  if (status === 503) {
    return {
      ok: false,
      invalid: false,
      error: "Executor could not check the credential. Try again.",
      status,
    };
  }
  if (status >= 200 && status < 300) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { sessions?: unknown }).sessions)
    ) {
      return { ok: true, invalid: false, status };
    }
    return {
      ok: false,
      invalid: false,
      error: "This address did not answer the browser channel",
      status,
    };
  }
  return {
    ok: false,
    invalid: false,
    error: `Executor rejected the key check (${status})`,
    status,
  };
}

export function isAllowedExecutorOrigin(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") return isLoopbackHost(parsed.hostname);
    return false;
  } catch {
    return false;
  }
}

export function localCandidates(): string[] {
  return LOCAL_HOSTS.flatMap((host) => LOCAL_PORTS.map((port) => `http://${host}:${port}`));
}

export function expandUserInput(raw: string): string[] {
  const value = raw.trim().replace(/\/+$/, "");
  if (!value) return [];
  if (/^https?:\/\//i.test(value)) return [value];
  const hostPart = value.split(/[/?#]/, 1)[0] ?? "";
  let hostname = hostPart;
  try {
    hostname = new URL(`https://${hostPart}`).hostname;
  } catch {
    hostname = hostPart.replace(/:\d+$/, "");
  }
  const allowHttp = isLoopbackHost(hostname);
  const hasPort = /:\d+$/.test(hostPart) && !/^\[[^\]]+\]$/.test(hostPart);
  if (hasPort) {
    return allowHttp ? [`https://${value}`, `http://${value}`] : [`https://${value}`];
  }
  const secure = [`https://${value}`];
  const withPorts = LOCAL_PORTS.map((port) => `https://${value}:${port}`);
  return allowHttp ? [...secure, `http://${value}`, ...withPorts] : [...secure, ...withPorts];
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "[::1]") return true;
  if (/\.(ts\.net|local|internal|lan|home\.arpa)$/.test(host)) return true;

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function candidatesFromTabs(urls: readonly (string | undefined)[]): string[] {
  const origins = new Set<string>();
  for (const url of urls) {
    if (!url) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) continue;
      if (!isPrivateHost(parsed.hostname)) continue;
      origins.add(parsed.origin);
    } catch {
      continue;
    }
  }
  return [...origins];
}

const fetchWithDeadline = (url: string, timeoutMs: number) =>
  Effect.gen(function* () {
    const http = yield* HttpFetch;
    const controller = new AbortController();
    const request = Effect.gen(function* () {
      const response = yield* http.fetch(url, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      const body = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () => new Error("body failed"),
      });
      return { response, body };
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())));

    const settled = yield* request.pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.catch(() => Effect.succeed(Option.none<{ response: Response; body: string }>())),
    );
    if (Option.isNone(settled)) {
      controller.abort();
    }
    return settled;
  });

export const probeExecutor = (baseUrl: string, options?: { readonly timeoutMs?: number }) =>
  Effect.gen(function* () {
    const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
    const base = baseUrl.trim().replace(/\/$/, "");
    if (!base) {
      return { ok: false, verdict: "no-url", error: "No Executor URL" } satisfies ProbeResult;
    }

    const started = yield* Clock.currentTimeMillis;
    const elapsed = Effect.map(Clock.currentTimeMillis, (now) =>
      Math.max(0, Math.round(now - started)),
    );

    const first = yield* fetchWithDeadline(base + BRIDGE_PROBE_PATH, timeoutMs);
    if (Option.isNone(first)) {
      return {
        ok: false,
        verdict: "unreachable",
        error: "Unreachable, check the URL, or join the tailnet",
        ms: yield* elapsed,
        url: base,
      } satisfies ProbeResult;
    }

    const { response, body } = first.value;
    if ((response.status === 401 || response.status === 403) && /browser.?bridge/i.test(body)) {
      return {
        ok: true,
        verdict: "executor",
        status: response.status,
        ms: yield* elapsed,
        url: base,
      } satisfies ProbeResult;
    }

    for (const path of ["/api/health", "/health"] as const) {
      const health = yield* fetchWithDeadline(base + path, timeoutMs);
      if (
        Option.isSome(health) &&
        health.value.response.ok &&
        /"status"\s*:\s*"(ok|degraded)"/.test(health.value.body)
      ) {
        return {
          ok: false,
          verdict: "bridge-missing",
          error: "Executor is here, but browser control is not enabled on it",
          status: health.value.response.status,
          ms: yield* elapsed,
          url: base,
        } satisfies ProbeResult;
      }
    }

    return {
      ok: false,
      verdict: "not-executor",
      error: "Something else is answering on this address",
      ms: yield* elapsed,
      url: base,
    } satisfies ProbeResult;
  });

export const detectExecutor = (
  candidates: readonly string[],
  options?: { readonly timeoutMs?: number; readonly limit?: number },
): Effect.Effect<DetectResult, never, HttpFetch> =>
  Effect.gen(function* () {
    const list = [
      ...new Set(candidates.filter(Boolean).map((url) => url.trim().replace(/\/$/, ""))),
    ];
    if (list.length === 0) {
      return {
        ok: false,
        verdict: "unreachable",
        error: "No addresses to try",
        tried: [],
      } satisfies DetectResult;
    }

    const limit = Math.max(1, options?.limit ?? POOL);
    let nearest: ProbeResult | null = null;
    const tried: string[] = [];

    for (let start = 0; start < list.length; start += limit) {
      const batch = list.slice(start, start + limit);
      tried.push(...batch);
      const probes = yield* Effect.forEach(
        batch,
        (url) =>
          probeExecutor(
            url,
            options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
          ),
        { concurrency: limit },
      );

      const found = probes.find((probe) => probe.ok);
      if (found) {
        return {
          ok: true,
          ...(found.url !== undefined ? { url: found.url } : {}),
          ...(found.ms !== undefined ? { ms: found.ms } : {}),
          ...(found.status !== undefined ? { status: found.status } : {}),
          tried,
        } satisfies DetectResult;
      }

      for (const probe of probes) {
        if (probe.verdict === "bridge-missing") {
          nearest = probe;
          break;
        }
        if (probe.verdict === "not-executor" && nearest?.verdict !== "bridge-missing") {
          nearest ??= probe;
        }
      }
    }

    if (nearest) {
      return {
        ok: false,
        verdict: nearest.verdict,
        ...(nearest.url !== undefined ? { url: nearest.url } : {}),
        ...(nearest.error !== undefined ? { error: nearest.error } : {}),
        tried,
      } satisfies DetectResult;
    }

    return {
      ok: false,
      verdict: "unreachable",
      error: `No Executor found at any of ${list.length} addresses`,
      tried,
    } satisfies DetectResult;
  });
