import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect } from "vitest";
import { SESSION_SYNC_DEFAULTS } from "../src/contracts/session-sync.ts";
import {
  ACTIVITY_KEY,
  SETTINGS_KEY,
  activeAuthMethod,
  activeBearerToken,
  redactSettings,
} from "../src/contracts/settings.ts";
import { sameBinding, syncBinding } from "../src/implementation/session-policy.ts";
import { SettingsStore, SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeMemoryStorageLayer } from "./helpers.ts";

function makeStoreLayer(store: Record<string, unknown>) {
  return SettingsStoreLive.pipe(Layer.provide(makeMemoryStorageLayer(store, { asyncTick: true })));
}

describe("settings-store", () => {
  it.effect("damaged settings keep agents out, and a new installation lets them in", () =>
    Effect.gen(function* () {
      const paused = (store: Record<string, unknown>) =>
        SettingsStore.pipe(
          Effect.flatMap((svc) => svc.getSettings()),
          Effect.map((settings) => settings.agentsPaused),
          Effect.provide(makeStoreLayer(store)),
        );
      for (const damaged of [null, [], 7, "text"]) {
        expect(yield* paused({ [SETTINGS_KEY]: damaged })).toBe(true);
      }
      expect(yield* paused({})).toBe(false);
      expect(yield* paused({ [SETTINGS_KEY]: { groupTitle: "Executor" } })).toBe(false);
    }),
  );

  it.effect("an activity write cannot revert a security setting made alongside it", () => {
    const store: Record<string, unknown> = {};
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      yield* svc.setSettings({ accessMode: "full", advancedMode: true });

      yield* Effect.all(
        [
          svc.pushActivity({ kind: "browser-use", message: "agent clicked" }),
          svc.setSettings({ accessMode: "limited", advancedMode: false }),
        ],
        { concurrency: "unbounded" },
      );

      const settings = yield* svc.getSettings();
      expect(settings.accessMode).toBe("limited");
      expect(settings.advancedMode).toBe(false);
      expect((yield* svc.getActivity()).length).toBe(1);
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("concurrent settings writes both survive", () => {
    const store: Record<string, unknown> = {};
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      yield* svc.setSettings({ accessMode: "full" });
      yield* Effect.all(
        [
          svc.setSettings({ allowedHosts: ["example.com"] }),
          svc.setSettings({ accessMode: "limited" }),
        ],
        { concurrency: "unbounded" },
      );

      const settings = yield* svc.getSettings();
      expect(settings.accessMode).toBe("limited");
      expect(settings.allowedHosts).toEqual(["example.com"]);
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("concurrent activity appends do not drop each other", () => {
    const store: Record<string, unknown> = {};
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      yield* Effect.forEach(
        Array.from({ length: 10 }, (_unused, index) => index),
        (index) => svc.pushActivity({ id: `e${index}`, kind: "tab", message: `event ${index}` }),
        { concurrency: "unbounded" },
      );
      const activity = yield* svc.getActivity();
      expect(activity.length).toBe(10);
      expect(activity.map((entry) => entry.id).sort()).toEqual(
        Array.from({ length: 10 }, (_unused, index) => `e${index}`).sort(),
      );
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("settings never carry the activity log, however it arrives", () => {
    const store: Record<string, unknown> = {
      [SETTINGS_KEY]: { accessMode: "limited", activity: [{ id: "legacy" }] },
    };
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      const settings = yield* svc.getSettings();
      expect("activity" in settings).toBe(false);

      yield* svc.setSettings({
        ...({ activity: [{ id: "sneaky" }] } as Record<string, unknown>),
      });
      expect((store[SETTINGS_KEY] as Record<string, unknown>).activity).toBeUndefined();
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("an existing log is migrated out of the settings blob on first read", () => {
    const store: Record<string, unknown> = {
      [SETTINGS_KEY]: {
        accessMode: "full",
        activity: [{ id: "old", t: 1, kind: "tab", message: "before" }],
      },
    };
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      const activity = yield* svc.getActivity();
      expect(activity).toEqual([{ id: "old", t: 1, kind: "tab", message: "before" }]);
      expect(store[ACTIVITY_KEY]).toEqual([{ id: "old", t: 1, kind: "tab", message: "before" }]);
      expect((yield* svc.getSettings()).accessMode).toBe("full");
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("the log is capped so it cannot grow without bound", () => {
    const store: Record<string, unknown> = {};
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      for (let index = 0; index < 85; index += 1) {
        yield* svc.pushActivity({ id: `e${index}`, kind: "tab", message: `event ${index}` });
      }
      const activity = yield* svc.getActivity();
      expect(activity.length).toBe(80);
      expect(activity[0]?.id).toBe("e84");
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect(
    "a legacy checkbox survives a later write that does not mention developer tools",
    () => {
      const store: Record<string, unknown> = {
        [SETTINGS_KEY]: { advancedMode: true, executorUrl: "https://saved.example" },
      };
      return Effect.gen(function* () {
        const svc = yield* SettingsStore;
        yield* svc.setSettings({ connectionName: "desktop" });

        const settings = yield* svc.getSettings();
        expect(settings.cdpMode).toBe("session");
        expect(settings.advancedMode).toBe(true);
        expect(settings.connectionName).toBe("desktop");
        expect((store[SETTINGS_KEY] as Record<string, unknown>).cdpMode).toBe("session");
      }).pipe(Effect.provide(makeStoreLayer(store)));
    },
  );

  it.effect("an explicit always-on choice survives saving the address", () => {
    const store: Record<string, unknown> = {};
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      yield* svc.setSettings({ cdpMode: "always" });
      yield* svc.setSettings({ executorUrl: "https://saved.example" });

      const settings = yield* svc.getSettings();
      expect(settings.cdpMode).toBe("always");
      expect(settings.advancedMode).toBe(true);
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("entries can be removed individually or all at once", () => {
    const store: Record<string, unknown> = {};
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      yield* svc.pushActivity({ id: "keep", kind: "tab", message: "keep" });
      yield* svc.pushActivity({ id: "drop", kind: "tab", message: "drop" });

      const afterRemove = yield* svc.removeActivityEntry("drop");
      expect(afterRemove.map((entry) => entry.id)).toEqual(["keep"]);

      expect(yield* svc.clearActivity()).toEqual([]);
      expect(yield* svc.getActivity()).toEqual([]);
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("binds stored credentials to their origin so changing URL never leaks tokens", () => {
    const store: Record<string, unknown> = {
      [SETTINGS_KEY]: {
        executorUrl: "https://one.example",
        executorApiKey: "ex_secret_token_123456",
      },
    };
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      const initial = yield* svc.getSettings();
      expect(initial.credentialOrigin).toBe("https://one.example");
      expect(activeBearerToken(initial)).toBe("ex_secret_token_123456");

      const switched = yield* svc.setSettings({ executorUrl: "https://other.example" });
      expect(activeAuthMethod(switched)).toBe("none");
      expect(activeBearerToken(switched)).toBe("");
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect(
    "setSettingsIfGeneration rejects stale writes after credentialGeneration advances",
    () => {
      const store: Record<string, unknown> = {
        [SETTINGS_KEY]: {
          executorUrl: "https://one.example",
          credentialOrigin: "https://one.example",
          credentialGeneration: 4,
          authMethod: "oauth",
          oauthAccessToken: "at_current",
        },
      };
      return Effect.gen(function* () {
        const svc = yield* SettingsStore;
        const stale = yield* svc.setSettingsIfGeneration(3, { oauthAccessToken: "at_stale" });
        expect(stale.applied).toBe(false);
        expect(stale.settings.oauthAccessToken).toBe("at_current");

        const current = yield* svc.setSettingsIfGeneration(4, { oauthAccessToken: "at_updated" });
        expect(current.applied).toBe(true);
        expect(current.settings.oauthAccessToken).toBe("at_updated");
      }).pipe(Effect.provide(makeStoreLayer(store)));
    },
  );

  it.effect(
    "session sync is on by default, with sensitive sites excluded and local browsers allowed",
    () =>
      Effect.gen(function* () {
        const svc = yield* SettingsStore;
        const { sessionSync, allowSensitiveScreenshots } = yield* svc.getSettings();
        expect(sessionSync).toMatchObject({
          enabled: true,
          what: { cookiesAndAuth: true, openTabs: true, siteStorage: true, indexedDb: false },
          sharedAccessConfirmed: true,
          requireVerifiedHardware: false,
          workspaceId: "default",
        });
        expect(sessionSync.excludedDomains).toEqual(
          expect.arrayContaining(["chase.com", "coinbase.com", "1password.com"]),
        );
        expect(allowSensitiveScreenshots).toBe(false);
      }).pipe(Effect.provide(makeStoreLayer({}))),
  );

  it.effect("workspace lists, exclusions and a pause survive other writes and a reload", () => {
    const store: Record<string, unknown> = {};
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      const { sessionSync } = yield* svc.getSettings();
      yield* svc.setSettings({
        sessionSync: {
          ...sessionSync,
          enabled: false,
          workspaceId: "work",
          workspaces: [
            { id: "default", allowedDomains: [] },
            { id: "work", allowedDomains: ["https://Corp.test/path"] },
          ],
          excludedDomains: ["*.Secret.test"],
        },
      });
      yield* svc.setSettings({ sessionMinutes: 60 });
      const reloaded = yield* SettingsStore.pipe(
        Effect.flatMap((again) => again.getSettings()),
        Effect.provide(makeStoreLayer(store)),
      );
      expect(reloaded.sessionSync).toMatchObject({
        enabled: false,
        workspaceId: "work",
        workspaces: [
          { id: "default", allowedDomains: [] },
          { id: "work", allowedDomains: ["corp.test"] },
        ],
        excludedDomains: ["secret.test"],
      });
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  const damaged = () => ({
    [SETTINGS_KEY]: {
      sessionSync: {
        enabled: true,
        requireVerifiedHardware: "no",
        excludedDomains: "none",
        workspaces: [{ id: "../x" }],
        targets: { homeCvm: 1 },
      },
    },
  });

  it.effect("a damaged sync policy is switched off until a workspace is picked", () =>
    Effect.gen(function* () {
      const svc = yield* SettingsStore;
      const { sessionSync } = yield* svc.getSettings();
      expect(sessionSync).toMatchObject({
        enabled: false,
        problem: "malformed_policy",
        workspaceId: "",
        requireVerifiedHardware: true,
        sharedAccessConfirmed: false,
      });
      expect(sessionSync.excludedDomains).toContain("chase.com");

      // An unrelated write must not turn it into a valid policy.
      yield* svc.setSettings({ sessionMinutes: 60 });
      yield* svc.patchSessionSync({ enabled: true });
      expect((yield* svc.getSettings()).sessionSync).toEqual(sessionSync);

      yield* svc.patchSessionSync({ workspaceId: "work" });
      const { sessionSync: picked } = yield* svc.patchSessionSync({ enabled: true });
      expect(picked).toMatchObject({ enabled: true, workspaceId: "work" });
      expect(picked.problem).toBeUndefined();
    }).pipe(Effect.provide(makeStoreLayer(damaged()))),
  );

  it.effect("an earlier choice of places has to be confirmed, also after other writes", () => {
    const { sharedAccessConfirmed: _new, ...earlier } = SESSION_SYNC_DEFAULTS;
    const targets = { browserTee: true, desktop: false, wasmBrowser: true, homeCvm: false };
    const store = { [SETTINGS_KEY]: { sessionSync: { ...earlier, targets } } };
    return Effect.gen(function* () {
      const svc = yield* SettingsStore;
      const confirmed = svc
        .getSettings()
        .pipe(Effect.map(({ sessionSync }) => sessionSync.sharedAccessConfirmed));
      expect(yield* confirmed).toBe(false);
      yield* svc.setSettings({ sessionMinutes: 60 });
      yield* svc.patchSessionSync({ what: { openTabs: false } });
      expect(yield* confirmed).toBe(false);
      yield* svc.patchSessionSync({ sharedAccessConfirmed: true });
      expect(yield* confirmed).toBe(true);
    }).pipe(Effect.provide(makeStoreLayer(store)));
  });

  it.effect("changes to the sync policy made at the same time are all kept", () =>
    Effect.gen(function* () {
      const svc = yield* SettingsStore;
      yield* Effect.all(
        [
          svc.patchSessionSync({ requireVerifiedHardware: false }),
          svc.patchSessionSync({ excludedDomains: { add: ["one.test"] } }),
          svc.patchSessionSync({ excludedDomains: { add: ["two.test"], remove: ["chase.com"] } }),
          svc.patchSessionSync({ what: { openTabs: false } }),
          svc.patchSessionSync({ what: { indexedDb: true } }),
          svc.patchSessionSync({ allowedDomains: { workspaceId: "work", add: ["corp.test"] } }),
          svc.setSettings({ sessionMinutes: 60 }),
        ],
        { concurrency: "unbounded" },
      );
      const { sessionSync, sessionMinutes } = yield* svc.getSettings();
      expect(sessionMinutes).toBe(60);
      expect(sessionSync).toMatchObject({
        enabled: true,
        requireVerifiedHardware: false,
        what: { cookiesAndAuth: true, openTabs: false, siteStorage: true, indexedDb: true },
        workspaces: [
          { id: "default", allowedDomains: [] },
          { id: "personal", allowedDomains: [] },
          { id: "work", allowedDomains: ["corp.test"] },
        ],
      });
      expect(sessionSync.excludedDomains).toEqual(
        expect.arrayContaining(["one.test", "two.test", "irs.gov"]),
      );
      expect(sessionSync.excludedDomains).not.toContain("chase.com");
    }).pipe(Effect.provide(makeStoreLayer({}))),
  );

  it.effect("what the panel is shown tells one sign-in from the next, and no secret", () =>
    Effect.gen(function* () {
      const svc = yield* SettingsStore;
      const shown = (secret: string, credentialGeneration: number) =>
        svc
          .setSettings({
            executorUrl: "https://tank.example",
            executorApiKey: secret,
            credentialGeneration,
          })
          .pipe(Effect.map(redactSettings));
      const first = yield* shown("secret-one", 1);
      const second = yield* shown("secret-two", 2);
      expect(sameBinding(syncBinding(first), syncBinding(first))).toBe(true);
      expect(sameBinding(syncBinding(first), syncBinding(second))).toBe(false);
      expect(JSON.stringify([first, second, syncBinding(second)])).not.toContain("secret-");

      // A change of policy keeps the sign-in, and still makes another binding.
      const patched = redactSettings(yield* svc.patchSessionSync({ what: { openTabs: false } }));
      expect(patched.credentialGeneration).toBe(2);
      expect(sameBinding(syncBinding(second), syncBinding(patched))).toBe(false);
    }).pipe(Effect.provide(makeStoreLayer({}))),
  );
});
