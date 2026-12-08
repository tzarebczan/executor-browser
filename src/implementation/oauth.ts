import { Clock, Duration, Effect, Option } from "effect";
import type { OAuthDiscovery } from "../contracts/protocol.ts";
import { HttpFetch } from "../contracts/services.ts";
import type { ExtensionSettings } from "../contracts/settings.ts";
import { isLoopbackHost } from "./access-policy.ts";

export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const OAUTH_SCOPE = "executor offline_access";
const DISCOVERY_TIMEOUT_MS = 3_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface StartedDeviceAuthorization {
  readonly clientId: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string | undefined;
  readonly intervalSec: number;
  readonly expiresAt: number;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string | undefined;
  readonly resource: string;
}

export type DevicePollOutcome =
  | { readonly kind: "pending" }
  | { readonly kind: "slow_down"; readonly retryAfterSec?: number | undefined }
  | { readonly kind: "denied" }
  | { readonly kind: "expired" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "token";
      readonly accessToken: string;
      readonly refreshToken: string;
      readonly expiresAt: number;
    };

export type RefreshTokenOutcome =
  | {
      readonly ok: true;
      readonly accessToken: string;
      readonly refreshToken: string;
      readonly expiresAt: number;
    }
  | { readonly ok: false; readonly invalid: boolean; readonly error: string };

function safeOAuthUrl(value: unknown, requireHttps = false): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:") return parsed.href;
    if (parsed.protocol === "http:" && !requireHttps && isLoopbackHost(parsed.hostname)) {
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseJson(response: Response): Effect.Effect<Record<string, unknown> | null> {
  return Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () => null,
  }).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.map((value) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null,
    ),
  );
}

const fetchOmitCookiesJson = (url: string, init: RequestInit, timeoutMs: number) =>
  Effect.gen(function* () {
    const http = yield* HttpFetch;
    const controller = new AbortController();
    const exchange = Effect.gen(function* () {
      const response = yield* http.fetch(url, {
        ...init,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
      const payload = yield* parseJson(response);
      return { response, payload };
    });
    const settled = yield* exchange.pipe(
      Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.catch(() =>
        Effect.succeed(
          Option.none<{
            readonly response: Response;
            readonly payload: Record<string, unknown> | null;
          }>(),
        ),
      ),
    );
    if (Option.isNone(settled)) {
      controller.abort();
    }
    return settled;
  });

const fetchOmitCookies = (url: string, init: RequestInit, timeoutMs: number) =>
  Effect.gen(function* () {
    const http = yield* HttpFetch;
    const controller = new AbortController();
    const settled = yield* http
      .fetch(url, {
        ...init,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      })
      .pipe(
        Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.catch(() => Effect.succeed(Option.none<Response>())),
      );
    if (Option.isNone(settled)) {
      controller.abort();
    }
    return settled;
  });

function collectOrigin(target: Set<string>, value: unknown, requireHttps: boolean): void {
  const safe = safeOAuthUrl(value, requireHttps);
  if (!safe) return;
  try {
    target.add(new URL(safe).origin);
  } catch {
    // ignore malformed URL
  }
}

export const discoverProtectedOrigins = (
  executorUrl: string,
): Effect.Effect<readonly string[], never, HttpFetch> =>
  Effect.gen(function* () {
    let origin: string;
    let requireHttps = false;
    try {
      const parsed = new URL(executorUrl.trim());
      if (parsed.protocol === "https:") {
        requireHttps = true;
      } else if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) {
        return [] as readonly string[];
      }
      origin = parsed.origin;
    } catch {
      return [] as readonly string[];
    }
    const collected = new Set<string>([origin]);
    const identityRes = yield* fetchOmitCookiesJson(
      `${origin}/.well-known/executor`,
      { method: "GET", headers: { accept: "application/json" } },
      DISCOVERY_TIMEOUT_MS,
    );
    if (Option.isSome(identityRes) && identityRes.value.response.ok) {
      const origins = identityRes.value.payload?.origins;
      if (origins && typeof origins === "object" && !Array.isArray(origins)) {
        for (const value of Object.values(origins as Record<string, unknown>)) {
          collectOrigin(collected, value, requireHttps);
        }
      }
    }
    return Array.from(collected);
  });

export const discoverOAuth = (
  executorUrl: string,
): Effect.Effect<OAuthDiscovery, never, HttpFetch> =>
  Effect.gen(function* () {
    let origin: string;
    let requireHttps = false;
    try {
      const parsed = new URL(executorUrl.trim());
      if (parsed.protocol === "https:") {
        requireHttps = true;
      } else if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) {
        return { supported: false };
      }
      origin = parsed.origin;
    } catch {
      return { supported: false };
    }

    const authServerRes = yield* fetchOmitCookiesJson(
      `${origin}/.well-known/oauth-authorization-server`,
      { method: "GET", headers: { accept: "application/json" } },
      DISCOVERY_TIMEOUT_MS,
    );
    if (Option.isNone(authServerRes) || !authServerRes.value.response.ok) {
      return { supported: false };
    }
    const meta = authServerRes.value.payload;
    if (!meta) return { supported: false };

    const registrationEndpoint = safeOAuthUrl(meta.registration_endpoint, requireHttps);
    const deviceAuthorizationEndpoint = safeOAuthUrl(
      meta.device_authorization_endpoint,
      requireHttps,
    );
    const tokenEndpoint = safeOAuthUrl(meta.token_endpoint, requireHttps);
    const revocationEndpoint = safeOAuthUrl(meta.revocation_endpoint, requireHttps);

    if (!registrationEndpoint || !deviceAuthorizationEndpoint || !tokenEndpoint) {
      return { supported: false };
    }

    const protectedSet = new Set<string>([origin]);
    collectOrigin(protectedSet, meta.issuer, requireHttps);
    collectOrigin(protectedSet, registrationEndpoint, requireHttps);
    collectOrigin(protectedSet, deviceAuthorizationEndpoint, requireHttps);
    collectOrigin(protectedSet, tokenEndpoint, requireHttps);
    collectOrigin(protectedSet, revocationEndpoint, requireHttps);

    let resource = `${origin}/api`;
    const [protectedRes, identityRes] = yield* Effect.all([
      fetchOmitCookiesJson(
        `${origin}/.well-known/oauth-protected-resource/api`,
        { method: "GET", headers: { accept: "application/json" } },
        DISCOVERY_TIMEOUT_MS,
      ),
      fetchOmitCookiesJson(
        `${origin}/.well-known/executor`,
        { method: "GET", headers: { accept: "application/json" } },
        DISCOVERY_TIMEOUT_MS,
      ),
    ]);

    if (Option.isSome(identityRes) && identityRes.value.response.ok) {
      const origins = identityRes.value.payload?.origins;
      if (origins && typeof origins === "object" && !Array.isArray(origins)) {
        for (const value of Object.values(origins as Record<string, unknown>)) {
          collectOrigin(protectedSet, value, requireHttps);
        }
      }
    }

    if (Option.isSome(protectedRes) && protectedRes.value.response.ok) {
      const protectedMeta = protectedRes.value.payload;
      const declared = safeOAuthUrl(protectedMeta?.resource, requireHttps);
      if (declared) resource = declared;
    } else if (Option.isSome(identityRes) && identityRes.value.response.ok) {
      const origins = identityRes.value.payload?.origins;
      const apiOrigin =
        origins && typeof origins === "object" && !Array.isArray(origins)
          ? safeOAuthUrl((origins as Record<string, unknown>).api, requireHttps)
          : undefined;
      if (apiOrigin) {
        resource = `${new URL(apiOrigin).origin}/api`;
      }
    }
    collectOrigin(protectedSet, resource, requireHttps);

    return {
      supported: true,
      registrationEndpoint,
      deviceAuthorizationEndpoint,
      tokenEndpoint,
      ...(revocationEndpoint ? { revocationEndpoint } : {}),
      resource,
      protectedOrigins: Array.from(protectedSet),
    } satisfies OAuthDiscovery;
  });

export const startDeviceAuthorization = (
  discovery: OAuthDiscovery,
): Effect.Effect<
  | { readonly ok: true; readonly started: StartedDeviceAuthorization }
  | { readonly ok: false; readonly error: string },
  never,
  HttpFetch
> =>
  Effect.gen(function* () {
    if (
      !discovery.supported ||
      !discovery.registrationEndpoint ||
      !discovery.deviceAuthorizationEndpoint ||
      !discovery.tokenEndpoint ||
      !discovery.resource
    ) {
      return { ok: false as const, error: "This Executor does not offer browser sign-in." };
    }

    const regRes = yield* fetchOmitCookiesJson(
      discovery.registrationEndpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          client_name: "Executor Browser",
          token_endpoint_auth_method: "none",
          grant_types: [DEVICE_CODE_GRANT_TYPE, "refresh_token"],
          response_types: [],
          scope: OAUTH_SCOPE,
        }),
      },
      REQUEST_TIMEOUT_MS,
    );
    if (Option.isNone(regRes) || !regRes.value.response.ok) {
      return {
        ok: false as const,
        error: "Could not register with Executor. Use an API key instead.",
      };
    }
    const regBody = regRes.value.payload;
    const clientId = typeof regBody?.client_id === "string" ? regBody.client_id : "";
    if (!clientId) {
      return { ok: false as const, error: "Executor did not return a client id." };
    }

    const deviceParams = new URLSearchParams({
      client_id: clientId,
      scope: OAUTH_SCOPE,
      resource: discovery.resource,
    });
    const deviceRes = yield* fetchOmitCookiesJson(
      discovery.deviceAuthorizationEndpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: deviceParams.toString(),
      },
      REQUEST_TIMEOUT_MS,
    );
    if (Option.isNone(deviceRes) || !deviceRes.value.response.ok) {
      return {
        ok: false as const,
        error: "Could not start Executor sign-in. Try again or use an API key.",
      };
    }
    const deviceBody = deviceRes.value.payload;
    const deviceCode = typeof deviceBody?.device_code === "string" ? deviceBody.device_code : "";
    const userCode = typeof deviceBody?.user_code === "string" ? deviceBody.user_code : "";
    const requireHttps = discovery.tokenEndpoint.startsWith("https:");
    const verificationUri = safeOAuthUrl(deviceBody?.verification_uri, requireHttps);
    const verificationUriComplete = safeOAuthUrl(
      deviceBody?.verification_uri_complete,
      requireHttps,
    );
    const expiresIn =
      typeof deviceBody?.expires_in === "number" && deviceBody.expires_in > 0
        ? deviceBody.expires_in
        : 600;
    const intervalSec =
      typeof deviceBody?.interval === "number" && deviceBody.interval >= 1
        ? deviceBody.interval
        : 5;

    if (!deviceCode || !userCode || !verificationUri) {
      return { ok: false as const, error: "Unexpected response starting Executor sign-in." };
    }

    const now = yield* Clock.currentTimeMillis;
    return {
      ok: true as const,
      started: {
        clientId,
        deviceCode,
        userCode,
        verificationUri,
        ...(verificationUriComplete ? { verificationUriComplete } : {}),
        intervalSec,
        expiresAt: now + expiresIn * 1000,
        tokenEndpoint: discovery.tokenEndpoint,
        ...(discovery.revocationEndpoint
          ? { revocationEndpoint: discovery.revocationEndpoint }
          : {}),
        resource: discovery.resource,
      },
    };
  });

export const pollDeviceTokenOnce = (
  started: Pick<StartedDeviceAuthorization, "tokenEndpoint" | "deviceCode" | "clientId">,
): Effect.Effect<DevicePollOutcome, never, HttpFetch> =>
  Effect.gen(function* () {
    const body = new URLSearchParams({
      grant_type: DEVICE_CODE_GRANT_TYPE,
      device_code: started.deviceCode,
      client_id: started.clientId,
    });
    const res = yield* fetchOmitCookiesJson(
      started.tokenEndpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
      },
      REQUEST_TIMEOUT_MS,
    );
    if (Option.isNone(res)) {
      return { kind: "pending" as const };
    }
    const { response, payload } = res.value;
    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after") ?? "0");
      return {
        kind: "slow_down" as const,
        ...(Number.isFinite(retry) && retry > 0 ? { retryAfterSec: retry } : {}),
      };
    }
    if (response.status === 408 || response.status >= 500) {
      return { kind: "slow_down" as const };
    }
    if (response.ok) {
      const accessToken = typeof payload?.access_token === "string" ? payload.access_token : "";
      const refreshToken = typeof payload?.refresh_token === "string" ? payload.refresh_token : "";
      const expiresIn =
        typeof payload?.expires_in === "number" && payload.expires_in > 0
          ? payload.expires_in
          : 3600;
      if (!accessToken) {
        return { kind: "error" as const, message: "Executor did not return an access token." };
      }
      const now = yield* Clock.currentTimeMillis;
      return {
        kind: "token" as const,
        accessToken,
        refreshToken,
        expiresAt: now + expiresIn * 1000,
      };
    }
    const code = typeof payload?.error === "string" ? payload.error : "";
    if (code === "authorization_pending") return { kind: "pending" as const };
    if (code === "slow_down") return { kind: "slow_down" as const };
    if (code === "access_denied") return { kind: "denied" as const };
    if (code === "expired_token" || code === "invalid_grant") return { kind: "expired" as const };
    return {
      kind: "error" as const,
      message:
        typeof payload?.error_description === "string" && payload.error_description
          ? payload.error_description
          : `Sign-in failed (HTTP ${response.status})`,
    };
  });

export const refreshOAuthToken = (
  settings: Pick<
    ExtensionSettings,
    "oauthRefreshToken" | "oauthClientId" | "oauthTokenEndpoint" | "oauthResource"
  >,
): Effect.Effect<RefreshTokenOutcome, never, HttpFetch> =>
  Effect.gen(function* () {
    if (!settings.oauthRefreshToken || !settings.oauthClientId || !settings.oauthTokenEndpoint) {
      return { ok: false as const, invalid: true, error: "Sign in with Executor again." };
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: settings.oauthRefreshToken,
      client_id: settings.oauthClientId,
      ...(settings.oauthResource ? { resource: settings.oauthResource } : {}),
    });
    const res = yield* fetchOmitCookiesJson(
      settings.oauthTokenEndpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
      },
      REQUEST_TIMEOUT_MS,
    );
    if (Option.isNone(res)) {
      return { ok: false as const, invalid: false, error: "Could not refresh Executor sign-in." };
    }
    const { response, payload } = res.value;
    if (response.ok) {
      const accessToken = typeof payload?.access_token === "string" ? payload.access_token : "";
      const refreshToken =
        typeof payload?.refresh_token === "string" && payload.refresh_token
          ? payload.refresh_token
          : settings.oauthRefreshToken;
      const expiresIn =
        typeof payload?.expires_in === "number" && payload.expires_in > 0
          ? payload.expires_in
          : 3600;
      if (!accessToken) {
        return { ok: false as const, invalid: false, error: "Token refresh returned no token." };
      }
      const now = yield* Clock.currentTimeMillis;
      return {
        ok: true as const,
        accessToken,
        refreshToken,
        expiresAt: now + expiresIn * 1000,
      };
    }
    const errorCode = typeof payload?.error === "string" ? payload.error : "";
    const invalid =
      errorCode === "invalid_grant" ||
      errorCode === "unauthorized_client" ||
      errorCode === "invalid_client" ||
      (response.status === 400 &&
        (errorCode === "invalid_request" ||
          errorCode === "unsupported_grant_type" ||
          errorCode === "invalid_scope" ||
          errorCode === "invalid_target")) ||
      (response.status === 401 && errorCode !== "temporarily_unavailable");
    return {
      ok: false as const,
      invalid,
      error: invalid
        ? "Your Executor sign-in expired or was revoked. Sign in again."
        : `Token refresh failed (HTTP ${response.status})`,
    };
  });

export const revokeOAuthToken = (
  settings: Pick<
    ExtensionSettings,
    "oauthAccessToken" | "oauthRefreshToken" | "oauthClientId" | "oauthRevocationEndpoint"
  >,
): Effect.Effect<void, never, HttpFetch> =>
  Effect.gen(function* () {
    const token = settings.oauthRefreshToken || settings.oauthAccessToken;
    if (!token || !settings.oauthClientId || !settings.oauthRevocationEndpoint) return;
    const body = new URLSearchParams({
      token,
      client_id: settings.oauthClientId,
    });
    yield* fetchOmitCookies(
      settings.oauthRevocationEndpoint,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
      3_000,
    ).pipe(Effect.asVoid);
  });
