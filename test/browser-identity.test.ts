import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect, test } from "vitest";
import {
  detectBrowser,
  localToolAddress,
  preferredConnectionName,
  resolveClientIdentity,
} from "../src/implementation/browser-identity.ts";
import { makeMemoryStorageLayer, makeRuntimeLayer } from "./helpers.ts";

describe("browser-identity", () => {
  test("detects Chromium products from UA", () => {
    expect(detectBrowser("Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36", false)).toBe("Chrome");
    expect(detectBrowser("Mozilla/5.0 Chrome/120.0.0.0 Edg/120.0.0.0", false)).toBe("Edge");
    expect(detectBrowser("Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36", true)).toBe("Brave");
  });

  test("Chrome without a label stays desktop so existing agents keep working", () => {
    expect(preferredConnectionName("Chrome", "")).toBe("desktop");
    expect(preferredConnectionName("Chromium", "")).toBe("desktop");
    expect(preferredConnectionName("Brave", "")).toBe("brave");
    expect(preferredConnectionName("Edge", "")).toBe("edge");
  });

  test("a user label and a previously assigned name win", () => {
    expect(preferredConnectionName("Chrome", "Work")).toBe("work");
    expect(preferredConnectionName("Brave", "", "labBrave")).toBe("labBrave");
  });

  test("the display name is tools.browser.user plus the connection", () => {
    expect(localToolAddress("desktop")).toBe("tools.browser.user.desktop");
    expect(localToolAddress("brave")).toBe("tools.browser.user.brave");
  });

  it.effect("persists a stable instanceId and reads manifest version from runtime", () => {
    const store: Record<string, unknown> = {};
    const env = Layer.mergeAll(
      makeMemoryStorageLayer(store),
      makeRuntimeLayer({ version: "0.12.1", uuid: "stable-uuid-1" }),
    );
    return Effect.gen(function* () {
      const first = yield* resolveClientIdentity({ connectionLabel: "", connectionName: "" });
      const second = yield* resolveClientIdentity({ connectionLabel: "", connectionName: "" });
      expect(first.instanceId).toBe("stable-uuid-1");
      expect(second.instanceId).toBe("stable-uuid-1");
      expect(first.client.version).toBe("0.12.1");
      expect(first.connectionName).toBe("desktop");
    }).pipe(Effect.provide(env));
  });
});
