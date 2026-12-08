import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect, test } from "vitest";
import {
  detectBrowser,
  detectPlatform,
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

  test("detects OS platform from hint or UA and combines with browser name", () => {
    expect(detectPlatform("Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0")).toBe("linux");
    expect(detectPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("mac");
    expect(detectPlatform("", "Windows")).toBe("win");
    expect(detectPlatform("Mozilla/5.0 (X11; CrOS x86_64) Chrome/131.0.0.0")).toBe("cros");

    expect(preferredConnectionName("Chrome", "", undefined, "linux")).toBe("chrome-linux");
    expect(preferredConnectionName("Chrome", "", "desktop", "linux")).toBe("chrome-linux");
    expect(preferredConnectionName("Chrome", "", "linux-chrome", "linux")).toBe("chrome-linux");
    expect(preferredConnectionName("Brave", "", undefined, "mac")).toBe("brave-mac");
    expect(preferredConnectionName("Edge", "", undefined, "Windows")).toBe("edge-win");
  });

  test("falls back to desktop or browser name when platform is unavailable", () => {
    expect(preferredConnectionName("Chrome", "")).toBe("desktop");
    expect(preferredConnectionName("Chromium", "")).toBe("desktop");
    expect(preferredConnectionName("Brave", "")).toBe("brave");
    expect(preferredConnectionName("Edge", "")).toBe("edge");
  });

  test("a user label and a previously assigned name win", () => {
    expect(preferredConnectionName("Chrome", "Work", undefined, "linux")).toBe("work");
    expect(preferredConnectionName("Brave", "", "labBrave", "linux")).toBe("labBrave");
  });

  test("the display name is tools.browser.user plus the connection", () => {
    expect(localToolAddress("desktop")).toBe("tools.browser.user.desktop");
    expect(localToolAddress("chrome-linux")).toBe("tools.browser.user.chrome-linux");
  });

  it.effect("persists a stable instanceId and detects platform+browser from runtime", () => {
    const store: Record<string, unknown> = {};
    const env = Layer.mergeAll(
      makeMemoryStorageLayer(store),
      makeRuntimeLayer({
        version: "0.1.0",
        uuid: "stable-uuid-1",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0 Safari/537.36",
        platform: "Linux",
      }),
    );
    return Effect.gen(function* () {
      const first = yield* resolveClientIdentity({ connectionLabel: "", connectionName: "" });
      const second = yield* resolveClientIdentity({ connectionLabel: "", connectionName: "" });
      expect(first.instanceId).toBe("stable-uuid-1");
      expect(second.instanceId).toBe("stable-uuid-1");
      expect(first.client.version).toBe("0.1.0");
      expect(first.connectionName).toBe("chrome-linux");
    }).pipe(Effect.provide(env));
  });
});
