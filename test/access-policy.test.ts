import { it } from "@effect/vitest";
import { Cause, Duration, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";
import { ACCESS_CODES, BrowserAccessError } from "../src/contracts/errors.ts";
import {
  assertToolAccess,
  getAccessState,
  hostAllowed,
  normalizeHosts,
  startControlSession,
} from "../src/implementation/access-policy.ts";
import { makeMemoryStorageLayer } from "./helpers.ts";

describe("access-policy", () => {
  it.effect("Limited mode restricts control to the owned group and configured hosts", () => {
    const store: Record<string, unknown> = {
      settings: { accessMode: "limited", allowedHosts: ["example.com"], sessionMinutes: 30 },
    };
    return Effect.gen(function* () {
      yield* assertToolAccess({
        tool: "snapshot",
        groupId: 4,
        tab: { id: 1, groupId: 4, url: "https://app.example.com/path" },
      });
      const exit = yield* Effect.exit(
        assertToolAccess({
          tool: "snapshot",
          groupId: 4,
          tab: { id: 2, groupId: 7, url: "https://app.example.com" },
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        expect(failure).toBeInstanceOf(BrowserAccessError);
        expect((failure as BrowserAccessError).message).toMatch(/agent's tab group/);
      }
      expect(hostAllowed("https://notexample.com", ["example.com"])).toBe(false);
    }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
  });

  it.effect("Full mode requires an active expiring session and ignores Limited host scope", () => {
    const store: Record<string, unknown> = {
      settings: { accessMode: "full", allowedHosts: ["example.com"], sessionMinutes: 30 },
    };
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const before = yield* Effect.exit(
        assertToolAccess({
          tool: "snapshot",
          groupId: 4,
          tab: { id: 2, groupId: 7, url: "https://private.test" },
        }),
      );
      expect(Exit.isFailure(before)).toBe(true);

      yield* startControlSession();
      expect((yield* getAccessState).sessionActive).toBe(true);
      yield* assertToolAccess({
        tool: "snapshot",
        groupId: 4,
        tab: { id: 2, groupId: 7, url: "https://private.test" },
      });

      // Deterministically advance the Effect TestClock past 30 minutes.
      yield* TestClock.adjust(Duration.minutes(31));
      expect((yield* getAccessState).sessionActive).toBe(false);
      const afterExpiry = yield* Effect.exit(
        assertToolAccess({
          tool: "snapshot",
          groupId: 4,
          tab: { id: 2, groupId: 7, url: "https://private.test" },
        }),
      );
      expect(Exit.isFailure(afterExpiry)).toBe(true);
    }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
  });

  it.effect("refusals carry a code so callers can tell denial from a missing tab", () => {
    const store: Record<string, unknown> = {
      settings: { accessMode: "limited", allowedHosts: ["example.com"], sessionMinutes: 30 },
    };
    return Effect.gen(function* () {
      const hostExit = yield* Effect.exit(
        assertToolAccess({
          tool: "snapshot",
          groupId: 4,
          tab: { id: 2, groupId: 4, url: "https://elsewhere.test" },
        }),
      );
      expect(Exit.isFailure(hostExit)).toBe(true);
      if (Exit.isFailure(hostExit)) {
        expect((Cause.squash(hostExit.cause) as BrowserAccessError).code).toBe(
          ACCESS_CODES.hostNotAllowed,
        );
      }

      const groupExit = yield* Effect.exit(
        assertToolAccess({
          tool: "snapshot",
          groupId: 4,
          tab: { id: 2, groupId: 9, url: "https://app.example.com" },
        }),
      );
      expect(Exit.isFailure(groupExit)).toBe(true);
      if (Exit.isFailure(groupExit)) {
        expect((Cause.squash(groupExit.cause) as BrowserAccessError).code).toBe(
          ACCESS_CODES.outsideGroup,
        );
      }
    }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
  });

  it.effect("Advanced mode requires both its toggle and a control session", () => {
    const store: Record<string, unknown> = {
      settings: { accessMode: "limited", allowedHosts: ["example.com"], sessionMinutes: 30 },
    };
    return Effect.gen(function* () {
      const disabledExit = yield* Effect.exit(
        assertToolAccess({ tool: "evaluate", advanced: true }),
      );
      expect(Exit.isFailure(disabledExit)).toBe(true);
      if (Exit.isFailure(disabledExit)) {
        expect((Cause.squash(disabledExit.cause) as BrowserAccessError).code).toBe(
          ACCESS_CODES.advancedDisabled,
        );
      }

      store.settings = {
        accessMode: "limited",
        allowedHosts: ["example.com"],
        advancedMode: true,
        sessionMinutes: 30,
      };
      const sessionExit = yield* Effect.exit(
        assertToolAccess({ tool: "evaluate", advanced: true }),
      );
      expect(Exit.isFailure(sessionExit)).toBe(true);
      if (Exit.isFailure(sessionExit)) {
        expect((Cause.squash(sessionExit.cause) as BrowserAccessError).code).toBe(
          ACCESS_CODES.sessionRequired,
        );
      }
    }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
  });

  it.effect("Always-allowed tabs do not need an access window", () => {
    const store: Record<string, unknown> = {
      settings: { accessMode: "full", fullAccess: "always", sessionMinutes: 30 },
    };
    return Effect.gen(function* () {
      yield* assertToolAccess({
        tool: "snapshot",
        groupId: 4,
        tab: { id: 2, groupId: 7, url: "https://private.test" },
      });
      const state = yield* getAccessState;
      expect(state.sessionActive).toBe(false);
      expect(state.settings.fullAccess).toBe("always");
    }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
  });

  it.effect("Always-on developer tools do not need an access window", () => {
    const store: Record<string, unknown> = {
      settings: { accessMode: "limited", cdpMode: "always", sessionMinutes: 30 },
    };
    return Effect.gen(function* () {
      yield* assertToolAccess({ tool: "evaluate", advanced: true });
      const state = yield* getAccessState;
      expect(state.settings.cdpMode).toBe("always");
      expect(state.sessionActive).toBe(false);
    }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
  });

  it.effect(
    "blocks file:, view-source:, data:, blob:, Web Store, and restricted pendingUrl even on CDP tools",
    () => {
      const store: Record<string, unknown> = {
        settings: { accessMode: "full", fullAccess: "always", cdpMode: "always" },
      };
      return Effect.gen(function* () {
        for (const badUrl of [
          "file:///etc/passwd",
          "view-source:https://example.com",
          "data:text/html,<h1>hi</h1>",
          "blob:https://example.com/123",
          "https://chromewebstore.google.com/detail/foo",
          "https://chrome.google.com/webstore/detail/foo",
          "chrome://settings",
        ]) {
          const exit = yield* Effect.exit(
            assertToolAccess({
              tool: "evaluate",
              advanced: true,
              groupId: 1,
              tab: { id: 9, groupId: 1, url: badUrl },
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
        }

        const pendingExit = yield* Effect.exit(
          assertToolAccess({
            tool: "evaluate",
            advanced: true,
            groupId: 1,
            tab: {
              id: 9,
              groupId: 1,
              url: "https://example.com",
              pendingUrl: "file:///etc/hosts",
            },
          }),
        );
        expect(Exit.isFailure(pendingExit)).toBe(true);
      }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
    },
  );

  it.effect("blocks configured Executor origin even in full always-on mode", () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "http://127.0.0.1:4788",
        knownExecutorUrls: ["https://executor.internal:8445"],
        accessMode: "full",
        fullAccess: "always",
        cdpMode: "always",
      },
    };
    return Effect.gen(function* () {
      for (const blocked of [
        "http://127.0.0.1:4788/settings",
        "http://localhost:4788/settings",
        "http://localhost.:4788/settings",
        "http://[::1]:4788/settings",
        "http://[::ffff:127.0.0.1]:4788/settings",
        "https://executor.internal:8445/acme/settings",
        "https://executor.internal.:8445/acme/settings",
      ]) {
        const exit = yield* Effect.exit(
          assertToolAccess({
            tool: "snapshot",
            groupId: 1,
            tab: { id: 9, groupId: 1, url: blocked },
          }),
        );
        expect(Exit.isFailure(exit), blocked).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause) as BrowserAccessError;
          expect(failure.code).toBe(ACCESS_CODES.hostNotAllowed);
        }
      }
    }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
  });

  it.effect(
    "normalizeHosts strips schemes, paths, ports, wildcards, and rejects invalid entries",
    () =>
      Effect.sync(() => {
        expect(
          normalizeHosts(
            "https://github.com/org, https://*.linear.app:443/team, example.com./, ftp://bad.example, javascript:alert(1), user@evil.com, bad_host!",
          ),
        ).toEqual(["github.com", "linear.app", "example.com"]);
      }),
  );

  it.effect(
    "allows lifecycle tools (navigate, tabs.close) on a blank or drifted owned tab even with an allowlist",
    () => {
      const store: Record<string, unknown> = {
        settings: { accessMode: "limited", allowedHosts: ["github.com"], sessionMinutes: 30 },
      };
      return Effect.gen(function* () {
        yield* assertToolAccess({
          tool: "navigate",
          groupId: 4,
          tab: { id: 1, groupId: 4, url: "about:blank" },
        });
        yield* assertToolAccess({
          tool: "tabs.close",
          groupId: 4,
          tab: { id: 1, groupId: 4, url: "https://drifted.example" },
        });
        const snapshotExit = yield* Effect.exit(
          assertToolAccess({
            tool: "snapshot",
            groupId: 4,
            tab: { id: 1, groupId: 4, url: "about:blank" },
          }),
        );
        expect(Exit.isFailure(snapshotExit)).toBe(true);
      }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
    },
  );

  it.effect(
    "preserves IPv6 allowlists and fails closed if all configured entries are invalid",
    () =>
      Effect.gen(function* () {
        expect(normalizeHosts("[2001:db8::1], https://[2001:db8::2]:8443/app")).toEqual([
          "[2001:db8::1]",
          "[2001:db8::2]",
        ]);
        expect(hostAllowed("https://[2001:db8::1]/page", ["[2001:db8::1]"])).toBe(true);

        const brokenStore: Record<string, unknown> = {
          settings: {
            accessMode: "limited",
            allowedHosts: ["ftp://invalid.only"],
            sessionMinutes: 30,
          },
        };
        const exit = yield* Effect.exit(
          assertToolAccess({
            tool: "snapshot",
            groupId: 4,
            tab: { id: 1, groupId: 4, url: "https://example.com" },
          }).pipe(Effect.provide(makeMemoryStorageLayer(brokenStore))),
        );
        expect(Exit.isFailure(exit)).toBe(true);
      }),
  );

  it.effect(
    "invalidates a timed control session when credentialGeneration or executorUrl changes",
    () => {
      const store: Record<string, unknown> = {
        settings: {
          accessMode: "full",
          fullAccess: "session",
          sessionMinutes: 30,
          executorUrl: "https://a.example",
          credentialGeneration: 1,
        },
      };
      return Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        yield* startControlSession("User");
        expect((yield* getAccessState).sessionActive).toBe(true);

        // Rotating credential invalidates the active timed grant.
        store.settings = {
          ...(store.settings as Record<string, unknown>),
          credentialGeneration: 2,
        };
        expect((yield* getAccessState).sessionActive).toBe(false);

        // Re-grant under gen 2, then switch Executor origin.
        yield* startControlSession("User");
        expect((yield* getAccessState).sessionActive).toBe(true);
        store.settings = {
          ...(store.settings as Record<string, unknown>),
          executorUrl: "https://b.example",
        };
        expect((yield* getAccessState).sessionActive).toBe(false);
      }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
    },
  );

  it.effect(
    "blocks already-open Cloud dashboard tabs in All-tabs mode when connected via api.executor.sh",
    () => {
      const store: Record<string, unknown> = {
        settings: {
          accessMode: "full",
          fullAccess: "always",
          executorUrl: "https://api.executor.sh",
          protectedExecutorOrigins: [
            "https://api.executor.sh",
            "https://app.executor.sh",
            "https://executor.sh",
            "https://signin.executor.sh",
          ],
          sessionMinutes: 30,
        },
      };
      return Effect.gen(function* () {
        const dashboardExit = yield* Effect.exit(
          assertToolAccess({
            tool: "snapshot",
            groupId: 4,
            tab: { id: 10, groupId: -1, url: "https://app.executor.sh/org/acme/browsers" },
          }),
        );
        expect(Exit.isFailure(dashboardExit)).toBe(true);
        if (Exit.isFailure(dashboardExit)) {
          expect((Cause.squash(dashboardExit.cause) as BrowserAccessError).code).toBe(
            ACCESS_CODES.hostNotAllowed,
          );
        }

        const edgeExit = yield* Effect.exit(
          assertToolAccess({
            tool: "snapshot",
            groupId: 4,
            tab: { id: 11, groupId: -1, url: "https://executor.sh/org/acme/settings" },
          }),
        );
        expect(Exit.isFailure(edgeExit)).toBe(true);

        yield* assertToolAccess({
          tool: "snapshot",
          groupId: 4,
          tab: { id: 12, groupId: -1, url: "https://docs.example.com" },
        });
      }).pipe(Effect.provide(makeMemoryStorageLayer(store)));
    },
  );
});
