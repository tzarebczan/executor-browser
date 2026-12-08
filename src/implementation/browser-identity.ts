import { Effect } from "effect";
import { ChromeRuntime, ChromeStorage } from "../contracts/services.ts";
import { INSTANCE_KEY, type ExtensionSettings } from "../contracts/settings.ts";

export function detectBrowser(userAgent = "", brave = false): string {
  if (brave) return "Brave";
  if (/Edg\//.test(userAgent)) return "Edge";
  if (/OPR\/|Opera/i.test(userAgent)) return "Opera";
  if (/Vivaldi/i.test(userAgent)) return "Vivaldi";
  if (/Firefox\//.test(userAgent)) return "Firefox";
  if (/Chrome\//.test(userAgent)) return "Chrome";
  return "Chromium";
}

export function detectPlatform(userAgent = "", platformHint = ""): string {
  const candidates = [platformHint, userAgent];
  for (const raw of candidates) {
    if (!raw) continue;
    if (/cros|chrome\s*os/i.test(raw)) return "cros";
    if (/android/i.test(raw)) return "android";
    if (/mac|darwin/i.test(raw)) return "mac";
    if (/win/i.test(raw)) return "win";
    if (/linux|x11/i.test(raw)) return "linux";
  }
  return "";
}

function slugConnectionName(raw: string, fallback = "desktop"): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return /^[a-z][a-z0-9-]*$/.test(cleaned) ? cleaned : fallback;
}

export function preferredConnectionName(
  browser: string,
  label: string,
  assigned?: string,
  platform = "",
): string {
  const trimmed = label.trim();
  const os = detectPlatform("", platform);
  const product = browser || "Chrome";
  const lower = product.toLowerCase();
  const browserSlug =
    lower === "chrome" || lower === "chromium" ? "chrome" : slugConnectionName(product);
  if (
    assigned &&
    /^[A-Za-z_][A-Za-z0-9_-]*$/.test(assigned) &&
    !(assigned === "desktop" && !trimmed && os) &&
    !(os && !trimmed && assigned === slugConnectionName(`${os}-${browserSlug}`))
  ) {
    return assigned;
  }
  if (trimmed) return slugConnectionName(trimmed);
  if (os) return slugConnectionName(`${browserSlug}-${os}`);
  if (lower === "chrome" || lower === "chromium") return "desktop";
  return browserSlug;
}

export function localToolAddress(connectionName: string | null | undefined): string {
  return `tools.browser.user.${connectionName || "desktop"}`;
}

export const getInstanceId = Effect.gen(function* () {
  const storage = yield* ChromeStorage;
  const runtime = yield* ChromeRuntime;
  const stored = yield* storage.get(INSTANCE_KEY);
  const existing = stored[INSTANCE_KEY];
  if (typeof existing === "string" && existing.length > 0) return existing;
  const id = runtime.randomUuid();
  yield* storage.set({ [INSTANCE_KEY]: id });
  return id;
});

export interface ClientIdentity {
  readonly browser: string;
  readonly instanceId: string;
  readonly label: string;
  readonly connectionName: string;
  readonly client: {
    readonly name: "executor-browser";
    readonly version: string;
    readonly instanceId: string;
    readonly browser: string;
    readonly label?: string;
  };
  readonly connection: {
    readonly integration: "browser";
    readonly name: string;
    readonly owner: "user";
  };
}

export const resolveClientIdentity = (
  settings: Pick<ExtensionSettings, "connectionLabel" | "connectionName">,
) =>
  Effect.gen(function* () {
    const runtime = yield* ChromeRuntime;
    const ua = runtime.userAgent();
    const browser = detectBrowser(ua, runtime.isBrave());
    const platform = detectPlatform(ua, runtime.platform());
    const instanceId = yield* getInstanceId;
    const label = settings.connectionLabel.trim();
    const connectionName = preferredConnectionName(
      browser,
      label,
      settings.connectionName || undefined,
      platform,
    );
    return {
      browser,
      instanceId,
      label: label || browser,
      connectionName,
      client: {
        name: "executor-browser" as const,
        version: runtime.manifestVersion(),
        instanceId,
        browser,
        ...(label ? { label } : {}),
      },
      connection: {
        integration: "browser" as const,
        name: connectionName,
        owner: "user" as const,
      },
    } satisfies ClientIdentity;
  });
