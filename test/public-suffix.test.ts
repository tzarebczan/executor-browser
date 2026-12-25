import { describe, expect, test } from "vitest";
import { SESSION_BUNDLE_SCHEMA, type SessionBundle } from "../src/contracts/session-sync.ts";
import { isPublicSuffix } from "../src/implementation/public-suffix.ts";
import * as suffixes from "../src/implementation/public-suffix.ts";
import {
  createSyncKey,
  openSessionBundle,
  sealSessionBundle,
} from "../src/implementation/session-seal.ts";
import { vi } from "vitest";

const SUFFIXES = [
  "com",
  "uk",
  "co.uk",
  ".co.uk",
  "CO.UK",
  "co.uk.",
  "com.au",
  "co.jp",
  "github.io",
  ".github.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "appspot.com",
  "s3.amazonaws.com",
  // A wildcard rule, and a name that is not ASCII.
  "anything.ck",
  "公司.cn",
  "xn--55qx5d.cn",
  // Not on the list: one label is a suffix anyway.
  "internal",
];

describe("public suffixes", () => {
  test.each(SUFFIXES)("%s is one", (domain) => expect(isPublicSuffix(domain)).toBe(true));

  test.each([
    "example.com",
    ".example.co.uk",
    "bbc.co.uk",
    "me.github.io",
    "my-app.pages.dev",
    "a.b.workers.dev",
    // The exception to `*.ck`.
    "www.ck",
    "notco.uk",
    "corp.internal",
    "10.0.0.1",
  ])("%s is not one", (domain) => expect(isPublicSuffix(domain)).toBe(false));

  test.each(["", ".", "..co.uk", "a b.com", "*.com", "example.com:443", "example.com/x"])(
    "%j can't be read, so it counts as one",
    (domain) => expect(isPublicSuffix(domain)).toBe(true),
  );
});

describe("a seal never holds a cookie of a public suffix", () => {
  const bundle = (origin: string, domain: string, hostOnly = false): SessionBundle => ({
    schema: SESSION_BUNDLE_SCHEMA,
    workspaceId: "work",
    origin,
    capturedAt: 1,
    cookies: [
      {
        name: "sid",
        value: "suffix-secret",
        domain,
        hostOnly,
        path: "/",
        expires: null,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ],
    localStorage: {},
    sessionStorage: {},
  });

  test.each(SUFFIXES)("sealing refuses %s", async (domain) => {
    const sealing = sealSessionBundle(createSyncKey(), bundle("https://shop.co.uk", domain), 1);
    const error = await sealing.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({ code: "invalid" });
    expect(JSON.stringify(error)).not.toContain("suffix-secret");
  });

  test("opening refuses one that another browser sealed", async () => {
    const key = createSyncKey();
    // Another browser may not know the list.
    const lax = vi.spyOn(suffixes, "coversPublicSuffix").mockReturnValue(false);
    const sealed = await sealSessionBundle(key, bundle("https://shop.co.uk", ".co.uk"), 1);
    lax.mockRestore();
    await expect(openSessionBundle(key, sealed, "work")).rejects.toMatchObject({
      code: "invalid_bundle",
    });
  });

  test.each([
    ["https://app.shop.co.uk", "shop.co.uk", false],
    ["https://me.github.io", "me.github.io", true],
    // Only for the host itself, so no other site gets it.
    ["https://github.io", "github.io", true],
    ["http://localhost:3000", "localhost", true],
  ])("takes for %s a cookie of %s (host only: %s)", async (origin, domain, hostOnly) => {
    const key = createSyncKey();
    const given = bundle(origin, domain, hostOnly);
    expect(await openSessionBundle(key, await sealSessionBundle(key, given, 1), "work")).toEqual(
      given,
    );
  });
});
