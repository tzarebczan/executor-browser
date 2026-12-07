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

function slugConnectionName(raw: string, fallback = "desktop"): string {
  const words = raw.toLowerCase().match(/[a-z0-9]+/g);
  if (!words || words.length === 0) return fallback;
  const slug = words
    .map((word, index) => (index === 0 ? word : `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`))
    .join("");
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(slug) ? slug : fallback;
}

export function preferredConnectionName(browser: string, label: string, assigned?: string): string {
  if (assigned && /^[A-Za-z_][A-Za-z0-9_]*$/.test(assigned)) return assigned;
  const trimmed = label.trim();
  if (trimmed) return slugConnectionName(trimmed);
  const product = browser || "Chrome";
  const lower = product.toLowerCase();
  if (lower === "chrome" || lower === "chromium") return "desktop";
  return slugConnectionName(product);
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
    const browser = detectBrowser(runtime.userAgent(), runtime.isBrave());
    const instanceId = yield* getInstanceId;
    const label = settings.connectionLabel.trim();
    const connectionName = preferredConnectionName(
      browser,
      label,
      settings.connectionName || undefined,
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
