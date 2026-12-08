import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import {
  DEVICE_CODE_GRANT_TYPE,
  OAUTH_SCOPE,
  discoverOAuth,
  pollDeviceTokenOnce,
  refreshOAuthToken,
  revokeOAuthToken,
  startDeviceAuthorization,
} from "../src/implementation/oauth.ts";
import { makeFetchLayer } from "./helpers.ts";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("oauth device authorization and token lifecycle", () => {
  test("discovers RFC 8628 device authorization with credentials omitted", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const http = makeFetchLayer((url, init) => {
      calls.push({ url, init });
      if (url === "https://executor.example/.well-known/oauth-authorization-server") {
        return jsonResponse({
          registration_endpoint: "https://executor.example/api/auth/oauth2/register",
          device_authorization_endpoint:
            "https://executor.example/api/auth/oauth2/device-authorization",
          token_endpoint: "https://executor.example/api/auth/oauth2/token",
          revocation_endpoint: "https://executor.example/api/auth/oauth2/revoke",
        });
      }
      if (url === "https://executor.example/.well-known/oauth-protected-resource/api") {
        return jsonResponse({ resource: "https://executor.example/api" });
      }
      return new Response("", { status: 404 });
    });

    const discovery = await Effect.runPromise(
      discoverOAuth("https://executor.example/org/acme").pipe(Effect.provide(http)),
    );

    expect(discovery).toEqual({
      supported: true,
      registrationEndpoint: "https://executor.example/api/auth/oauth2/register",
      deviceAuthorizationEndpoint: "https://executor.example/api/auth/oauth2/device-authorization",
      tokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      revocationEndpoint: "https://executor.example/api/auth/oauth2/revoke",
      resource: "https://executor.example/api",
      protectedOrigins: ["https://executor.example"],
    });
    expect(calls.every((call) => call.init?.credentials === "omit")).toBe(true);
    expect(calls.every((call) => call.init?.redirect === "error")).toBe(true);
  });

  test("returns supported: false when device_authorization_endpoint is absent (local server)", async () => {
    const http = makeFetchLayer((url) => {
      if (url === "http://127.0.0.1:4312/.well-known/oauth-authorization-server") {
        return jsonResponse({
          registration_endpoint: "http://127.0.0.1:4312/api/auth/oauth2/register",
          token_endpoint: "http://127.0.0.1:4312/api/auth/oauth2/token",
        });
      }
      return new Response("", { status: 404 });
    });

    const discovery = await Effect.runPromise(
      discoverOAuth("http://127.0.0.1:4312").pipe(Effect.provide(http)),
    );
    expect(discovery.supported).toBe(false);
  });

  test("registers public client, starts device flow, polls pending -> token, refreshes, and revokes", async () => {
    let pollCount = 0;
    const seen: Array<{ url: string; body: string; credentials: RequestCredentials | undefined }> =
      [];
    const http = makeFetchLayer((url, init) => {
      seen.push({
        url,
        body: typeof init?.body === "string" ? init.body : "",
        credentials: init?.credentials,
      });
      if (url.endsWith("/register")) {
        return jsonResponse({ client_id: "cli_browser_1" });
      }
      if (url.endsWith("/device-authorization")) {
        return jsonResponse({
          device_code: "dev_code_1",
          user_code: "BCDF-GHJK",
          verification_uri: "https://executor.example/device",
          verification_uri_complete: "https://executor.example/device?user_code=BCDF-GHJK",
          expires_in: 600,
          interval: 5,
        });
      }
      if (url.endsWith("/token")) {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes("grant_type=refresh_token")) {
          return jsonResponse({
            access_token: "at_rotated",
            refresh_token: "rt_rotated",
            expires_in: 3600,
          });
        }
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({ error: "authorization_pending" }, 400);
        }
        return jsonResponse({
          access_token: "at_initial",
          refresh_token: "rt_initial",
          expires_in: 3600,
        });
      }
      if (url.endsWith("/revoke")) {
        return jsonResponse({ ok: true });
      }
      return new Response("", { status: 404 });
    });

    const started = await Effect.runPromise(
      startDeviceAuthorization({
        supported: true,
        registrationEndpoint: "https://executor.example/api/auth/oauth2/register",
        deviceAuthorizationEndpoint:
          "https://executor.example/api/auth/oauth2/device-authorization",
        tokenEndpoint: "https://executor.example/api/auth/oauth2/token",
        revocationEndpoint: "https://executor.example/api/auth/oauth2/revoke",
        resource: "https://executor.example/api",
      }).pipe(Effect.provide(http)),
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.started.userCode).toBe("BCDF-GHJK");
    expect(started.started.clientId).toBe("cli_browser_1");

    const firstPoll = await Effect.runPromise(
      pollDeviceTokenOnce(started.started).pipe(Effect.provide(http)),
    );
    expect(firstPoll).toEqual({ kind: "pending" });

    const secondPoll = await Effect.runPromise(
      pollDeviceTokenOnce(started.started).pipe(Effect.provide(http)),
    );
    expect(secondPoll.kind).toBe("token");
    if (secondPoll.kind !== "token") return;
    expect(secondPoll.accessToken).toBe("at_initial");
    expect(secondPoll.refreshToken).toBe("rt_initial");

    const refreshed = await Effect.runPromise(
      refreshOAuthToken({
        oauthRefreshToken: secondPoll.refreshToken,
        oauthClientId: started.started.clientId,
        oauthTokenEndpoint: started.started.tokenEndpoint,
        oauthResource: started.started.resource,
      }).pipe(Effect.provide(http)),
    );
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      expect(refreshed.accessToken).toBe("at_rotated");
      expect(refreshed.refreshToken).toBe("rt_rotated");
    }

    await Effect.runPromise(
      revokeOAuthToken({
        oauthAccessToken: "at_rotated",
        oauthRefreshToken: "rt_rotated",
        oauthClientId: "cli_browser_1",
        oauthRevocationEndpoint: "https://executor.example/api/auth/oauth2/revoke",
      }).pipe(Effect.provide(http)),
    );

    expect(seen.every((entry) => entry.credentials === "omit")).toBe(true);
    expect(seen[0]?.body).toContain(DEVICE_CODE_GRANT_TYPE);
    expect(seen[0]?.body).toContain(OAUTH_SCOPE);
    expect(seen.some((entry) => entry.url.endsWith("/revoke"))).toBe(true);
  });

  test("rejects plaintext http OAuth discovery on non-private public hosts", async () => {
    let fetchCount = 0;
    const http = makeFetchLayer(() => {
      fetchCount += 1;
      return jsonResponse({});
    });
    const discovery = await Effect.runPromise(
      discoverOAuth("http://public-executor.example").pipe(Effect.provide(http)),
    );
    expect(discovery.supported).toBe(false);
    expect(fetchCount).toBe(0);
  });

  test("refreshOAuthToken classifies OAuth revocation errors without clearing on transient 403/500", async () => {
    const baseSettings = {
      oauthRefreshToken: "rt_live",
      oauthClientId: "cli_1",
      oauthTokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      oauthResource: "https://executor.example/api",
    };

    const waf403 = await Effect.runPromise(
      refreshOAuthToken(baseSettings).pipe(
        Effect.provide(
          makeFetchLayer((_url, init) => {
            expect(init?.redirect).toBe("error");
            return new Response("Forbidden by proxy", { status: 403 });
          }),
        ),
      ),
    );
    expect(waf403.ok).toBe(false);
    if (!waf403.ok) expect(waf403.invalid).toBe(false);

    const temp400 = await Effect.runPromise(
      refreshOAuthToken(baseSettings).pipe(
        Effect.provide(
          makeFetchLayer(() => jsonResponse({ error: "temporarily_unavailable" }, 400)),
        ),
      ),
    );
    expect(temp400.ok).toBe(false);
    if (!temp400.ok) expect(temp400.invalid).toBe(false);

    const revoked = await Effect.runPromise(
      refreshOAuthToken(baseSettings).pipe(
        Effect.provide(makeFetchLayer(() => jsonResponse({ error: "invalid_grant" }, 400))),
      ),
    );
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.invalid).toBe(true);

    const badRequest = await Effect.runPromise(
      refreshOAuthToken(baseSettings).pipe(
        Effect.provide(makeFetchLayer(() => jsonResponse({ error: "invalid_request" }, 400))),
      ),
    );
    expect(badRequest.ok).toBe(false);
    if (!badRequest.ok) expect(badRequest.invalid).toBe(true);
  });

  test("pollDeviceTokenOnce treats network failures, 408, and 5xx as retryable instead of aborting", async () => {
    const flow = {
      deviceCode: "dev_code_1",
      userCode: "BCDF-GHJK",
      verificationUri: "https://executor.example/device",
      verificationUriComplete: "https://executor.example/device?user_code=BCDF-GHJK",
      clientId: "cli_browser_1",
      tokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      revocationEndpoint: "",
      resource: "https://executor.example/api",
      intervalSec: 5,
      expiresAt: Date.now() + 60_000,
    };

    const netDrop = await Effect.runPromise(
      pollDeviceTokenOnce(flow).pipe(
        Effect.provide(
          makeFetchLayer(() => {
            throw new Error("network down");
          }),
        ),
      ),
    );
    expect(netDrop).toEqual({ kind: "pending" });

    const server503 = await Effect.runPromise(
      pollDeviceTokenOnce(flow).pipe(
        Effect.provide(makeFetchLayer(() => new Response("Unavailable", { status: 503 }))),
      ),
    );
    expect(server503).toEqual({ kind: "slow_down" });

    const timeout408 = await Effect.runPromise(
      pollDeviceTokenOnce(flow).pipe(
        Effect.provide(makeFetchLayer(() => new Response("Timeout", { status: 408 }))),
      ),
    );
    expect(timeout408).toEqual({ kind: "slow_down" });
  });

  test("discoverOAuth resolves Cloud API resource via /.well-known/executor when protected resource metadata is absent on app origin", async () => {
    const http = makeFetchLayer((url) => {
      if (url === "https://app.executor.sh/.well-known/oauth-authorization-server") {
        return jsonResponse({
          registration_endpoint: "https://app.executor.sh/api/auth/oauth2/register",
          device_authorization_endpoint: "https://app.executor.sh/api/auth/device/code",
          token_endpoint: "https://app.executor.sh/api/auth/oauth2/token",
          revocation_endpoint: "https://app.executor.sh/api/auth/oauth2/revoke",
        });
      }
      if (url === "https://app.executor.sh/.well-known/oauth-protected-resource/api") {
        return new Response("Not found", { status: 404 });
      }
      if (url === "https://app.executor.sh/.well-known/executor") {
        return jsonResponse({
          serverId: "cloud-123",
          kind: "cloud",
          origins: {
            dashboard: "https://app.executor.sh",
            api: "https://api.executor.sh",
            auth: "https://app.executor.sh",
          },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const discovery = await Effect.runPromise(
      discoverOAuth("https://app.executor.sh").pipe(Effect.provide(http)),
    );
    expect(discovery.supported).toBe(true);
    expect(discovery.resource).toBe("https://api.executor.sh/api");
    expect(discovery.protectedOrigins).toContain("https://app.executor.sh");
    expect(discovery.protectedOrigins).toContain("https://api.executor.sh");
  });

  test("discoverOAuth on api.executor.sh collects Cloud dashboard and auth origins in protectedOrigins", async () => {
    const http = makeFetchLayer((url) => {
      if (url === "https://api.executor.sh/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: "https://executor.sh/api/auth",
          registration_endpoint: "https://api.executor.sh/api/auth/oauth2/register",
          device_authorization_endpoint: "https://api.executor.sh/api/auth/device/code",
          token_endpoint: "https://api.executor.sh/api/auth/oauth2/token",
          revocation_endpoint: "https://api.executor.sh/api/auth/oauth2/revoke",
        });
      }
      if (url === "https://api.executor.sh/.well-known/oauth-protected-resource/api") {
        return jsonResponse({ resource: "https://api.executor.sh/api" });
      }
      if (url === "https://api.executor.sh/.well-known/executor") {
        return jsonResponse({
          serverId: "cloud-123",
          kind: "cloud",
          origins: {
            dashboard: "https://app.executor.sh",
            api: "https://api.executor.sh",
            auth: "https://signin.executor.sh",
          },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const discovery = await Effect.runPromise(
      discoverOAuth("https://api.executor.sh").pipe(Effect.provide(http)),
    );
    expect(discovery.supported).toBe(true);
    expect(discovery.resource).toBe("https://api.executor.sh/api");
    expect(discovery.protectedOrigins).toEqual(
      expect.arrayContaining([
        "https://api.executor.sh",
        "https://app.executor.sh",
        "https://executor.sh",
        "https://signin.executor.sh",
      ]),
    );
  });
});
