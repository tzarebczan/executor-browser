import { Clock, Context, Duration, Effect, Layer } from "effect";
import { ACCESS_CODES, BrowserAccessError, TOOL_CODES } from "../contracts/errors.ts";
import { BROWSER_TOOL_NAMES, TOOL_PREFIX_RE, type ControlledTab } from "../contracts/protocol.ts";
import type { ElementBox } from "../contracts/cua.ts";
import { ChromeStorage } from "../contracts/services.ts";
import {
  DEFAULT_GROUP_TITLE,
  GROUP_MIGRATION_KEY,
  GROUP_STORAGE_KEY,
} from "../contracts/settings.ts";
import {
  accessAdvertisement,
  accessHostLabel,
  assertToolAccess,
  blockedOriginDescriptors,
  effectiveAllowedHosts,
  endControlSession,
  getAccessState,
  hostAllowed,
  isAllowedPageUrl,
  isExecutorOrigin,
  reachesAllTabs,
  type BlockedOriginDescriptor,
} from "./access-policy.ts";
import { base64ByteLength, CdpTools, type CdpAccessScope } from "./cdp-tools.ts";
import {
  actionToolCall,
  elementRef,
  implicitRole,
  inspectFrame,
  parseVisualAction,
  readViewport,
  screenshotRefusal,
  toViewportPoint,
  withResolvedRef,
  type FrameFacts,
  type Point,
  type PointerGesture,
  type VisualTool,
} from "./cua-tools.ts";
import { redactUrl } from "./redact.ts";
import { isExcludedUrl } from "./session-policy.ts";
import { readSyncReceipts, receiptOf } from "./session-sync-receipt.ts";
import { SettingsStore } from "./settings-store.ts";

const SNAPSHOT_HANDLE_MAX = 24;
const NAV_COMMIT_MS = 400;
const NAV_SETTLE_MS = 15_000;
const TOOL_CAPTURE_GAP_MS = 1100;

interface SnapshotOption {
  readonly value: string;
  readonly label: string;
  readonly selected: boolean;
  readonly disabled?: boolean | undefined;
}

interface SnapshotNode {
  i: number;
  index: number;
  readonly tag: string;
  readonly role?: string | undefined;
  readonly name?: string | undefined;
  readonly text?: string | undefined;
  readonly href?: string | undefined;
  readonly type?: string | undefined;
  readonly value?: string | undefined;
  readonly hasValue?: boolean | undefined;
  readonly checked?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly options?: readonly SnapshotOption[] | undefined;
  readonly selector: string;
  readonly x: number;
  readonly y: number;
  readonly ref?: string | undefined;
  readonly interactive?: boolean | undefined;
  /** In the viewport's CSS pixels. Left out inside embedded frames, whose place is not known. */
  readonly box?: ElementBox | undefined;
  readonly frameId?: number | undefined;
  readonly __searchScore?: number | undefined;
}

interface SnapshotCacheEntry {
  readonly url: string;
  readonly snapshotId: number;
  readonly nodes: readonly (SnapshotNode & { readonly frameNodeIndex?: number | undefined })[];
}

function isRestrictedUrl(url = ""): boolean {
  return !isAllowedPageUrl(url);
}

const delay = (ms: number) => Effect.sleep(Duration.millis(ms));

export class BrowserTools extends Context.Service<
  BrowserTools,
  {
    readonly listAgentTabs: () => Effect.Effect<readonly ControlledTab[]>;
    readonly ensureAgentTabGroup: (tabIds: readonly number[]) => Effect.Effect<number | null>;
    readonly detachAll: () => Effect.Effect<void>;
    readonly detachTab: (tabId: number) => Effect.Effect<void>;
    readonly clearSnapshots: () => Effect.Effect<void>;
    readonly hasAttachedTab: (tabId: number) => boolean;
    readonly checkTabScope: (tab: chrome.tabs.Tab) => Effect.Effect<boolean>;
    readonly runBrowserTool: (
      tool: string,
      args?: Record<string, unknown>,
    ) => Effect.Effect<Record<string, unknown>>;
  }
>()("executor-browser/BrowserTools") {}

export const BrowserToolsLive = Layer.effect(
  BrowserTools,
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const settingsStore = yield* SettingsStore;
    const cdpTools = yield* CdpTools;
    const storageLayer = Layer.succeed(ChromeStorage, storage);
    const snapshotHandles = new Map<number, SnapshotCacheEntry>();
    let nextSnapshotId = 1;
    let lastToolCaptureAt = 0;

    const normalizeScriptResult = (raw: unknown): Record<string, unknown> => {
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        return raw as Record<string, unknown>;
      }
      return { ok: false, error: "Script did not run" };
    };

    const clearSnapshotHandle = (tabId: number | null | undefined) => {
      if (tabId != null) snapshotHandles.delete(Number(tabId));
    };

    const rememberSnapshot = (tabId: number, snapshot: SnapshotCacheEntry) => {
      snapshotHandles.set(Number(tabId), snapshot);
      while (snapshotHandles.size > SNAPSHOT_HANDLE_MAX) {
        const oldest = snapshotHandles.keys().next().value;
        if (oldest === undefined) break;
        snapshotHandles.delete(oldest);
      }
    };

    const resolveSnapshotHandle = (
      tab: chrome.tabs.Tab,
      nodeIndex: number,
      expectedSnapshotId?: unknown,
    ) => {
      if (!Number.isInteger(nodeIndex) || nodeIndex < 0) {
        return { ok: false as const, error: "nodeIndex must be a non-negative integer" };
      }
      const cached = tab.id != null ? snapshotHandles.get(tab.id) : undefined;
      if (!cached || cached.url !== tab.url) {
        clearSnapshotHandle(tab.id);
        return { ok: false as const, error: "Snapshot handle expired; take a new snapshot" };
      }
      if (expectedSnapshotId !== undefined && expectedSnapshotId !== cached.snapshotId) {
        return { ok: false as const, error: "Snapshot handle expired; take a new snapshot" };
      }
      if (nodeIndex >= cached.nodes.length) {
        return {
          ok: false as const,
          error: `Snapshot nodeIndex ${nodeIndex} is out of range (snapshot has ${cached.nodes.length} nodes)`,
        };
      }
      return { ok: true as const, handle: cached.nodes[nodeIndex]!, snapshotId: cached.snapshotId };
    };

    const snapshotActionFailure = (args: Record<string, unknown>, error: Error) => {
      if (
        typeof args.nodeIndex === "number" &&
        /frame.*(?:removed|not found|does not exist)|no frame with|no document with|execution context was destroyed/i.test(
          error.message,
        )
      ) {
        return Effect.succeed({ ok: false, error: "Snapshot frame expired; take a new snapshot" });
      }
      return Effect.fail(error);
    };

    const openDialogFailure = (tabId: number | null | undefined) => {
      if (tabId == null) return null;
      const dialog = cdpTools.getOpenDialog(tabId);
      if (!dialog) return null;
      return {
        ok: false as const,
        dialogOpen: true as const,
        dialog,
        error: `A JavaScript ${dialog.type ? `${dialog.type} ` : ""}dialog is open${dialog.message ? ` ("${dialog.message}")` : ""}; call dialog.handle first.`,
      };
    };

    const dialogOpenedResult = (
      action: string,
      dialog: { readonly type?: string | undefined; readonly message: string },
    ) => ({
      ok: true as const,
      dialogOpen: true as const,
      dialog,
      note: `${action} opened a JavaScript ${dialog.type ? `${dialog.type} ` : ""}dialog${dialog.message ? ` ("${dialog.message}")` : ""}; call dialog.handle next.`,
    });

    const tryCdpScope = (tab: chrome.tabs.Tab, tool: string) =>
      Effect.gen(function* () {
        if (typeof chrome === "undefined" || typeof chrome.debugger?.attach !== "function") {
          return null;
        }
        const groupId = yield* getOwnedGroupId;
        const access = yield* assertToolAccess({ tool, tab, groupId, advanced: true }).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (!access) return null;
        let tabOrigin = "";
        try {
          if (tab.url) tabOrigin = new URL(tab.url).origin;
        } catch {
          tabOrigin = "";
        }
        const scope: CdpAccessScope = {
          origin: tabOrigin,
          sessionId: access.session?.id ?? null,
          credentialGeneration: access.settings.credentialGeneration,
          expiresAt:
            access.settings.cdpMode === "session" ||
            (access.settings.accessMode === "full" && access.settings.fullAccess === "session")
              ? (access.session?.expiresAt ?? null)
              : null,
        };
        return scope;
      });

    const getGroupTitle = settingsStore.getSettings().pipe(
      Effect.map((settings) => settings.groupTitle || DEFAULT_GROUP_TITLE),
      Effect.catch(() => Effect.succeed(DEFAULT_GROUP_TITLE)),
    );

    const getOwnedGroupId = Effect.gen(function* () {
      const stored = yield* storage
        .get([GROUP_STORAGE_KEY, GROUP_MIGRATION_KEY])
        .pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));
      const groupId = stored[GROUP_STORAGE_KEY];
      if (typeof groupId === "number" && Number.isInteger(groupId)) {
        const exists = yield* Effect.tryPromise({
          try: () => chrome.tabGroups.get(groupId),
          catch: () => null,
        }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (exists) return groupId;
        yield* storage.remove(GROUP_STORAGE_KEY).pipe(Effect.ignore);
        yield* storage.set({ [GROUP_MIGRATION_KEY]: true }).pipe(Effect.ignore);
        return null;
      }

      if (stored[GROUP_MIGRATION_KEY]) return null;

      const title = yield* getGroupTitle;
      // Earlier versions stored their own title. Without one this is a new installation, and a group
      // that is there already is the user's own, whatever its name.
      if (title === DEFAULT_GROUP_TITLE) {
        yield* storage.set({ [GROUP_MIGRATION_KEY]: true }).pipe(Effect.ignore);
        return null;
      }
      const legacyGroups = yield* Effect.tryPromise({
        try: () => chrome.tabGroups.query({ title }),
        catch: () => [] as chrome.tabGroups.TabGroup[],
      }).pipe(Effect.catch(() => Effect.succeed([] as chrome.tabGroups.TabGroup[])));
      yield* storage.set({ [GROUP_MIGRATION_KEY]: true }).pipe(Effect.ignore);
      if (legacyGroups.length !== 1) return null;

      const legacyGroupId = legacyGroups[0]?.id;
      if (legacyGroupId === undefined) return null;
      yield* storage.set({ [GROUP_STORAGE_KEY]: legacyGroupId }).pipe(Effect.ignore);
      return legacyGroupId;
    });

    const listAgentTabs = () =>
      Effect.gen(function* () {
        const groupId = yield* getOwnedGroupId;
        if (groupId == null) return [] as readonly ControlledTab[];
        const tabs = yield* Effect.tryPromise({
          try: () => chrome.tabs.query({}),
          catch: () => [] as chrome.tabs.Tab[],
        }).pipe(Effect.catch(() => Effect.succeed([] as chrome.tabs.Tab[])));
        return tabs
          .filter(
            (tab): tab is chrome.tabs.Tab & { id: number } =>
              tab.groupId === groupId && tab.id != null,
          )
          .map((tab) => ({
            id: tab.id,
            title: tab.title ?? "",
            url: tab.url ?? "",
            active: Boolean(tab.active),
            windowId: tab.windowId,
            groupId: tab.groupId,
          }));
      });

    const ensureAgentTabGroup = (tabIds: readonly number[]) =>
      Effect.gen(function* () {
        const title = yield* getGroupTitle;
        let groupId = yield* getOwnedGroupId;
        if (groupId == null && tabIds.length > 0) {
          const ids = tabIds as [number, ...number[]];
          groupId = yield* Effect.tryPromise({
            try: () => chrome.tabs.group({ tabIds: ids }),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (groupId != null) {
            yield* Effect.tryPromise({
              try: () =>
                chrome.tabGroups.update(groupId!, { title, color: "blue", collapsed: false }),
              catch: () => undefined,
            }).pipe(Effect.ignore);
            yield* storage
              .set({ [GROUP_STORAGE_KEY]: groupId, [GROUP_MIGRATION_KEY]: true })
              .pipe(Effect.ignore);
          }
        } else if (groupId != null && tabIds.length > 0) {
          const ids = tabIds as [number, ...number[]];
          const targetGroupId = groupId;
          yield* Effect.tryPromise({
            try: () => chrome.tabs.group({ tabIds: ids, groupId: targetGroupId }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }
        return groupId ?? null;
      });

    const listControllableTabs = Effect.gen(function* () {
      const [state, groupId, tabs] = yield* Effect.all([
        getAccessState,
        getOwnedGroupId,
        Effect.tryPromise({
          try: () => chrome.tabs.query({}),
          catch: () => [] as chrome.tabs.Tab[],
        }).pipe(Effect.catch(() => Effect.succeed([] as chrome.tabs.Tab[]))),
      ]);
      return tabs
        .filter((tab): tab is chrome.tabs.Tab & { id: number } => {
          if (tab.id == null) return false;
          if (!/^https?:/i.test(String(tab.url ?? ""))) return false;
          if (isExecutorOrigin(tab.url, state.settings)) {
            return false;
          }
          if (
            state.settings.accessMode === "limited" &&
            !hostAllowed(
              tab.url,
              state.settings.allowedHosts,
              state.settings.allowedHostsConfigured === true,
            )
          ) {
            return false;
          }
          return reachesAllTabs(state) ? true : tab.groupId === groupId;
        })
        .map((tab) => ({
          id: tab.id,
          title: tab.title ?? "",
          url: tab.url ?? "",
          active: Boolean(tab.active),
          windowId: tab.windowId,
          groupId: tab.groupId,
          controlled: tab.groupId === groupId,
        }));
    });

    const resolveTab = (tabId: number | null, tool?: string) =>
      Effect.gen(function* () {
        const groupId = yield* getOwnedGroupId;
        let candidate: chrome.tabs.Tab | null = null;
        if (tabId != null) {
          candidate = yield* Effect.tryPromise({
            try: () => chrome.tabs.get(Number(tabId)),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (!candidate) return null;
        } else {
          const controllable = yield* listControllableTabs;
          const fallback =
            controllable.length === 0
              ? (yield* listAgentTabs()).filter((tab) => isAllowedPageUrl(tab.url))
              : [];
          const pool = controllable.length > 0 ? controllable : fallback;
          const preferred = pool.find((tab) => tab.active) ?? pool[0];
          if (!preferred) return null;
          candidate = yield* Effect.tryPromise({
            try: () => chrome.tabs.get(preferred.id),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (!candidate) return null;
        }
        yield* assertToolAccess({ tool, tab: candidate, groupId });
        return candidate;
      });

    const settledUrl = (tabId: number, fallback: string) =>
      Effect.gen(function* () {
        const [access, tab] = yield* Effect.all([
          getAccessState,
          Effect.tryPromise({
            try: () => chrome.tabs.get(tabId),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null))),
        ]);
        const landed = tab?.url || fallback;
        if (
          landed &&
          ((access.settings.accessMode === "limited" &&
            !hostAllowed(
              landed,
              access.settings.allowedHosts,
              access.settings.allowedHostsConfigured === true,
            )) ||
            isExecutorOrigin(landed, access.settings))
        ) {
          return `restricted://${accessHostLabel(landed)}`;
        }
        return landed;
      });

    const withNavigationWatch = <A, E, R>(
      tabId: number,
      action: Effect.Effect<A, E, R>,
    ): Effect.Effect<{ readonly value: A; readonly navigated: boolean }, E, R> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const tracker = { started: false, finished: false };
          const listener = (id: number, changeInfo: { url?: string; status?: string }) => {
            if (id !== tabId) return;
            if (changeInfo.url || changeInfo.status === "loading") tracker.started = true;
            if (changeInfo.status === "complete") tracker.finished = true;
          };
          chrome.tabs.onUpdated.addListener(listener);
          return { tracker, listener };
        }),
        ({ tracker }) =>
          Effect.gen(function* () {
            const value = yield* action;
            if (
              value &&
              typeof value === "object" &&
              (value as { dialogOpen?: unknown }).dialogOpen === true
            ) {
              return { value, navigated: false };
            }
            const commitBy = (yield* Clock.currentTimeMillis) + NAV_COMMIT_MS;
            while (!tracker.started && (yield* Clock.currentTimeMillis) < commitBy) {
              yield* delay(20);
            }
            if (!tracker.started) return { value, navigated: false };
            const settleBy = (yield* Clock.currentTimeMillis) + NAV_SETTLE_MS;
            while (!tracker.finished && (yield* Clock.currentTimeMillis) < settleBy) {
              yield* delay(25);
            }
            return { value, navigated: true };
          }),
        ({ listener }) => Effect.sync(() => chrome.tabs.onUpdated.removeListener(listener)),
      );

    const settleTab = (tabId: number) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const tracker = { finished: false };
          const listener = (id: number, changeInfo: { status?: string }) => {
            if (id === tabId && changeInfo.status === "complete") tracker.finished = true;
          };
          chrome.tabs.onUpdated.addListener(listener);
          return { tracker, listener };
        }),
        ({ tracker }) =>
          Effect.gen(function* () {
            const settleBy = (yield* Clock.currentTimeMillis) + NAV_SETTLE_MS;
            while (!tracker.finished && (yield* Clock.currentTimeMillis) < settleBy) {
              const tab = yield* Effect.tryPromise({
                try: () => chrome.tabs.get(tabId),
                catch: () => null,
              }).pipe(Effect.catch(() => Effect.succeed(null)));
              if (!tab) return;
              if (tab.status === "complete" && tab.url) return;
              yield* delay(25);
            }
          }),
        ({ listener }) => Effect.sync(() => chrome.tabs.onUpdated.removeListener(listener)),
      );

    const takeSnapshot = (
      tabId: number | null,
      options: Record<string, unknown> = {},
      search?: { text: string; role: string; exact: boolean },
    ) =>
      Effect.gen(function* () {
        const tab = yield* resolveTab(tabId, "snapshot");
        if (!tab?.id) return { ok: false, error: "No tab", code: TOOL_CODES.noTab };
        const dialogBlocked = openDialogFailure(tab.id);
        if (dialogBlocked) return dialogBlocked;
        if (isRestrictedUrl(tab.url)) {
          return {
            ok: false,
            error: "Can't snapshot browser chrome pages",
            tab: { id: tab.id, url: tab.url },
          };
        }
        const accessState = yield* getAccessState;
        const frameAllowedHosts = effectiveAllowedHosts(accessState.settings);
        const restrictFrames = frameAllowedHosts.length > 0;
        const blocked = blockedOriginDescriptors(accessState.settings);
        const maxNodes = Math.min(1000, Math.max(1, Number(options.maxNodes) || 200));
        const snapshotId = options.remember === false ? 0 : nextSnapshotId++;
        const frames = yield* Effect.tryPromise({
          try: () =>
            chrome.scripting.executeScript({
              target: { tabId: tab.id!, allFrames: !restrictFrames },
              args: [
                {
                  max: maxNodes,
                  search,
                  includeHidden: Boolean(options.includeHidden),
                  snapshotId,
                  blocked,
                  allowedHosts: frameAllowedHosts,
                },
              ],
              func: (opts: {
                max: number;
                search?: { text: string; role: string; exact: boolean } | undefined;
                includeHidden: boolean;
                snapshotId: number;
                blocked: readonly BlockedOriginDescriptor[];
                allowedHosts: readonly string[];
              }) => {
                try {
                  const parsed = new URL(location.href);
                  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
                  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
                  if (
                    host === "chromewebstore.google.com" ||
                    (host === "chrome.google.com" && parsed.pathname.startsWith("/webstore"))
                  ) {
                    return null;
                  }
                  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
                  const loopback =
                    host === "localhost" ||
                    host.endsWith(".localhost") ||
                    host === "0.0.0.0" ||
                    host === "::1" ||
                    host === "[::1]" ||
                    host === "::ffff:127.0.0.1" ||
                    host === "[::ffff:127.0.0.1]" ||
                    host === "::ffff:7f00:1" ||
                    host === "[::ffff:7f00:1]" ||
                    /^127(?:\.\d{1,3}){3}$/.test(host);
                  for (const item of opts.blocked) {
                    if (parsed.protocol !== item.protocol || port !== item.port) continue;
                    if (host === item.host || (loopback && item.loopback)) return null;
                  }
                  if (
                    opts.allowedHosts.length > 0 &&
                    !opts.allowedHosts.some(
                      (allowed) => host === allowed || host.endsWith(`.${allowed}`),
                    )
                  ) {
                    return null;
                  }
                } catch {
                  return null;
                }
                const max = opts.max;
                const nodes: SnapshotNode[] = [];
                const capturedRefs: Array<WeakRef<Element> | Element> = [];
                let truncated = false;
                const SKIP_TAGS = new Set([
                  "script",
                  "style",
                  "noscript",
                  "svg",
                  "path",
                  "template",
                  "head",
                  "meta",
                  "link",
                ]);
                const INTERACTIVE_TAGS = new Set([
                  "a",
                  "button",
                  "input",
                  "textarea",
                  "select",
                  "option",
                  "summary",
                ]);
                const INTERACTIVE_ROLES = new Set([
                  "button",
                  "link",
                  "textbox",
                  "checkbox",
                  "radio",
                  "combobox",
                  "listbox",
                  "menuitem",
                  "menuitemcheckbox",
                  "menuitemradio",
                  "option",
                  "tab",
                  "switch",
                  "slider",
                  "searchbox",
                  "spinbutton",
                ]);
                const HEADING_TAGS = new Set([
                  "h1",
                  "h2",
                  "h3",
                  "h4",
                  "h5",
                  "h6",
                  "legend",
                  "caption",
                ]);
                const CONTAINER_TAGS = new Set([
                  "body",
                  "center",
                  "div",
                  "section",
                  "main",
                  "article",
                  "aside",
                  "header",
                  "footer",
                  "nav",
                  "table",
                  "tbody",
                  "thead",
                  "tfoot",
                  "tr",
                  "td",
                  "th",
                  "form",
                  "fieldset",
                  "ul",
                  "ol",
                  "li",
                  "p",
                  "label",
                  "span",
                  "dl",
                  "dt",
                  "dd",
                  "figure",
                  "figcaption",
                ]);
                const cleanText = (raw: string | null | undefined, limit = 100): string =>
                  (raw || "").replace(/\s+/g, " ").trim().slice(0, limit);
                const directTextOf = (el: Element): string => {
                  let text = "";
                  for (const child of el.childNodes) {
                    if (child.nodeType === 3) {
                      const part = (child.textContent || "").trim();
                      if (part) text = text ? `${text} ${part}` : part;
                    }
                  }
                  return cleanText(text, 100);
                };
                const labelledByText = (el: Element): string => {
                  const ids = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/);
                  const parts: string[] = [];
                  for (const id of ids) {
                    if (!id) continue;
                    const ref = document.getElementById(id);
                    const text = cleanText(ref?.textContent, 80);
                    if (text) parts.push(text);
                  }
                  return cleanText(parts.join(" "), 100);
                };
                const formLabelText = (el: Element): string => {
                  const labels = (el as HTMLInputElement).labels;
                  if (labels && labels.length > 0) {
                    const parts: string[] = [];
                    for (const label of labels) {
                      const text = cleanText(label.textContent, 80);
                      if (text) parts.push(text);
                    }
                    if (parts.length > 0) return cleanText(parts.join(" "), 100);
                  }
                  const enclosing = el.closest("label");
                  if (enclosing) return cleanText(enclosing.textContent, 100);
                  return "";
                };
                const selectorFor = (el: Element): string => {
                  if (el === document.body) return "body";
                  const esc = (v: string) =>
                    typeof CSS !== "undefined" && typeof CSS.escape === "function"
                      ? CSS.escape(v)
                      : v.replace(/([^\w-])/g, "\\$1");
                  if (el.id) return `#${esc(el.id)}`;
                  const tag = el.tagName.toLowerCase();
                  const nameAttr = el.getAttribute("name");
                  if (nameAttr && nameAttr.length <= 64) {
                    const candidate = `${tag}[name="${esc(nameAttr)}"]`;
                    try {
                      if (document.querySelectorAll(candidate).length === 1) return candidate;
                    } catch {
                      /* fall through */
                    }
                  }
                  const ariaAttr = el.getAttribute("aria-label");
                  if (ariaAttr && ariaAttr.length <= 64) {
                    const candidate = `${tag}[aria-label="${esc(ariaAttr)}"]`;
                    try {
                      if (document.querySelectorAll(candidate).length === 1) return candidate;
                    } catch {
                      /* fall through */
                    }
                  }
                  const path: string[] = [];
                  let current: Element | null = el;
                  while (current && current !== document.body) {
                    const cTag = current.tagName.toLowerCase();
                    const siblings = current.parentElement
                      ? [...current.parentElement.children].filter(
                          (candidate) => candidate.tagName === current!.tagName,
                        )
                      : [];
                    const suffix =
                      siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
                    path.unshift(`${cTag}${suffix}`);
                    current = current.parentElement;
                  }
                  return `body > ${path.join(" > ")}`;
                };
                const hasWordChar = (value: string): boolean => /[\p{L}\p{N}]/u.test(value);
                const searchScore = (
                  tag: string,
                  role: string,
                  type: string,
                  name: string,
                  href: string,
                ): number => {
                  const query = opts.search;
                  if (!query) return 1;
                  let implicit = tag;
                  if (tag === "a") implicit = "link";
                  else if (tag === "textarea") implicit = "textbox";
                  else if (tag === "select") implicit = "combobox";
                  else if (tag === "nav") implicit = "navigation";
                  else if (/^h[1-6]$/.test(tag)) implicit = "heading";
                  else if (tag === "input") {
                    implicit =
                      type === "checkbox" || type === "radio"
                        ? type
                        : type === "search"
                          ? "searchbox"
                          : ["button", "submit", "reset"].includes(type)
                            ? "button"
                            : "textbox";
                  }
                  if (
                    query.role &&
                    role !== query.role &&
                    implicit !== query.role &&
                    tag !== query.role
                  )
                    return 0;
                  if (!query.text) return 1;
                  const n = name.trim().toLowerCase();
                  const h = href.trim().toLowerCase();
                  const named = !(h && n === h);
                  if (query.exact) return named && n === query.text ? 3 : 0;
                  if (named && n === query.text) return 4;
                  if (named && n.startsWith(query.text)) return 3;
                  if (named && n.includes(query.text)) return 2;
                  return h.includes(query.text) ? 1 : 0;
                };
                let totalMatched = 0;
                const visit = (el: Element): boolean => {
                  if (!(el instanceof Element)) return false;
                  const tag = el.tagName.toLowerCase();
                  if (SKIP_TAGS.has(tag)) return false;
                  if (tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "hidden")
                    return false;
                  let computedStyle: CSSStyleDeclaration | null = null;
                  if (!opts.includeHidden && typeof getComputedStyle === "function") {
                    try {
                      computedStyle = getComputedStyle(el);
                      if (computedStyle.display === "none") return false;
                    } catch {
                      computedStyle = null;
                    }
                  }
                  const role = (el.getAttribute("role") || "").toLowerCase();
                  const htmlEl = el as HTMLElement;
                  const isFormControl = tag === "input" || tag === "textarea" || tag === "select";
                  const interactive =
                    INTERACTIVE_TAGS.has(tag) ||
                    INTERACTIVE_ROLES.has(role) ||
                    htmlEl.isContentEditable ||
                    htmlEl.onclick != null ||
                    (tag !== "body" && htmlEl.tabIndex >= 0);
                  const ariaLabel = cleanText(el.getAttribute("aria-label"), 100);
                  let name = "";
                  if (isFormControl) {
                    const inputType = (el.getAttribute("type") || "text").toLowerCase();
                    name =
                      ariaLabel ||
                      labelledByText(el) ||
                      formLabelText(el) ||
                      cleanText(el.getAttribute("placeholder"), 100) ||
                      cleanText(el.getAttribute("title"), 100) ||
                      (["button", "submit", "reset"].includes(inputType)
                        ? cleanText((el as HTMLInputElement).value, 100)
                        : "") ||
                      cleanText(el.getAttribute("name"), 100);
                  } else if (tag === "img") {
                    name = ariaLabel || cleanText(el.getAttribute("alt"), 100);
                  } else {
                    const childTitle =
                      tag === "a" || tag === "button"
                        ? cleanText(el.querySelector("[title]")?.getAttribute("title"), 100)
                        : "";
                    name =
                      ariaLabel ||
                      labelledByText(el) ||
                      cleanText(el.getAttribute("placeholder"), 100) ||
                      cleanText(
                        interactive || HEADING_TAGS.has(tag)
                          ? htmlEl.innerText || el.textContent
                          : directTextOf(el),
                        100,
                      ) ||
                      cleanText(el.getAttribute("title"), 100) ||
                      childTitle ||
                      cleanText(el.getAttribute("name"), 100) ||
                      cleanText(el.getAttribute("href"), 100);
                  }
                  const wrapsControl =
                    tag === "label" &&
                    el.querySelector("input, textarea, select") !== null &&
                    !interactive;
                  const direct = directTextOf(el);
                  const duplicatesParentInteractive =
                    !interactive &&
                    el.parentElement != null &&
                    INTERACTIVE_TAGS.has(el.parentElement.tagName.toLowerCase()) &&
                    direct.length > 0 &&
                    direct ===
                      cleanText(
                        (el.parentElement as HTMLElement).innerText || el.parentElement.textContent,
                        100,
                      );
                  const shouldEmit =
                    interactive ||
                    (tag === "img" && name.length > 0) ||
                    (HEADING_TAGS.has(tag) && name.length > 0) ||
                    (!wrapsControl &&
                      !duplicatesParentInteractive &&
                      (CONTAINER_TAGS.has(tag)
                        ? ariaLabel.length > 0 || (direct.length > 1 && hasWordChar(direct))
                        : name.length > 1 && hasWordChar(name)));
                  const score = searchScore(
                    tag,
                    role,
                    (el.getAttribute("type") || "text").toLowerCase(),
                    name,
                    tag === "a" ? el.getAttribute("href") || "" : "",
                  );
                  if (shouldEmit && score > 0) {
                    const r = el.getBoundingClientRect();
                    const styleHidden =
                      computedStyle != null &&
                      (computedStyle.display === "none" ||
                        computedStyle.visibility === "hidden" ||
                        computedStyle.visibility === "collapse" ||
                        computedStyle.opacity === "0");
                    if (opts.includeHidden || (r.width > 0 && r.height > 0 && !styleHidden)) {
                      totalMatched += 1;
                      if (!opts.search && nodes.length >= max) {
                        truncated = true;
                      } else {
                        const inputType =
                          tag === "input"
                            ? (el.getAttribute("type") || "text").toLowerCase()
                            : undefined;
                        let value: string | undefined;
                        let hasValue: boolean | undefined;
                        let checked: boolean | undefined;
                        let disabled: boolean | undefined;
                        let options: SnapshotOption[] | undefined;
                        if (tag === "input") {
                          const inputEl = el as HTMLInputElement;
                          if (inputType === "checkbox" || inputType === "radio") {
                            checked = Boolean(inputEl.checked);
                          } else if (inputType === "password") {
                            if (inputEl.value.length > 0) hasValue = true;
                          } else if (
                            inputType !== "file" &&
                            inputType !== "button" &&
                            inputType !== "submit" &&
                            inputType !== "reset" &&
                            inputEl.value
                          ) {
                            value = inputEl.value.slice(0, 120);
                          }
                          if (inputEl.disabled) disabled = true;
                        } else if (tag === "textarea") {
                          const ta = el as HTMLTextAreaElement;
                          if (ta.value) value = ta.value.slice(0, 120);
                          if (ta.disabled) disabled = true;
                        } else if (tag === "select") {
                          const sel = el as HTMLSelectElement;
                          if (sel.value) value = sel.value.slice(0, 120);
                          if (sel.disabled) disabled = true;
                          options = Array.from(sel.options)
                            .slice(0, 50)
                            .map((opt) => ({
                              value: opt.value,
                              label: cleanText(opt.textContent, 80),
                              selected: opt.selected,
                              ...(opt.disabled ? { disabled: true } : {}),
                            }));
                        } else if (tag === "button" && (el as HTMLButtonElement).disabled) {
                          disabled = true;
                        }
                        nodes.push({
                          i: nodes.length,
                          index: nodes.length,
                          ...(opts.search ? { __searchScore: score } : {}),
                          tag,
                          role: role || undefined,
                          name: name || undefined,
                          href: tag === "a" ? el.getAttribute("href") || undefined : undefined,
                          type: tag === "input" ? el.getAttribute("type") || undefined : undefined,
                          value,
                          hasValue,
                          checked,
                          disabled,
                          options,
                          selector: selectorFor(el),
                          x: Math.round(r.x + r.width / 2),
                          y: Math.round(r.y + r.height / 2),
                          interactive,
                          box: {
                            x: Math.round(r.x),
                            y: Math.round(r.y),
                            width: Math.round(r.width),
                            height: Math.round(r.height),
                          },
                        });
                        if (opts.search) {
                          nodes.sort((a, b) => (b.__searchScore ?? 0) - (a.__searchScore ?? 0));
                          if (nodes.length > max) {
                            nodes.pop();
                            truncated = true;
                          }
                        }
                        if (opts.snapshotId > 0) {
                          capturedRefs.push(typeof WeakRef === "function" ? new WeakRef(el) : el);
                        }
                      }
                    }
                  }
                  return tag !== "select";
                };
                const pending: Element[] = document.body ? [document.body] : [];
                while (pending.length > 0) {
                  const el = pending.pop()!;
                  if (visit(el)) {
                    for (let index = el.children.length - 1; index >= 0; index -= 1) {
                      pending.push(el.children[index]!);
                    }
                  }
                }
                if (opts.snapshotId > 0) {
                  const g = globalThis as unknown as {
                    __executorSnapshots?: Map<number, Array<WeakRef<Element> | Element>>;
                  };
                  const store = g.__executorSnapshots ?? new Map();
                  store.set(opts.snapshotId, capturedRefs);
                  while (store.size > 8) {
                    const oldest = store.keys().next().value;
                    if (oldest === undefined) break;
                    store.delete(oldest);
                  }
                  g.__executorSnapshots = store;
                }
                return {
                  url: location.href,
                  title: document.title,
                  nodes,
                  totalNodes: totalMatched,
                  truncated,
                };
              },
            }),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });

        const top = (frames.find((frame) => frame.frameId === 0)?.result ?? frames[0]?.result) as
          | {
              url?: string;
              title?: string;
              nodes?: SnapshotNode[];
              totalNodes?: number;
              truncated?: boolean;
            }
          | undefined;
        let truncated = false;
        let totalNodes = 0;
        const allNodes: Array<SnapshotNode & { frameNodeIndex?: number }> = frames.flatMap(
          (frame) => {
            const frameResult = frame.result as
              | { nodes?: SnapshotNode[]; totalNodes?: number; truncated?: boolean }
              | undefined;
            if (frameResult?.truncated) truncated = true;
            const frameNodes = frameResult?.nodes ?? [];
            totalNodes +=
              typeof frameResult?.totalNodes === "number"
                ? frameResult.totalNodes
                : frameNodes.length;
            return frameNodes.map((node, frameNodeIndex) => ({
              ...node,
              i: 0,
              index: 0,
              frameId: frame.frameId,
              frameNodeIndex,
            }));
          },
        );
        if (allNodes.length > maxNodes) truncated = true;
        if (search) allNodes.sort((a, b) => (b.__searchScore ?? 0) - (a.__searchScore ?? 0));
        const sliced = allNodes.slice(0, maxNodes);
        sliced.forEach((node, index) => {
          node.i = index;
          node.index = index;
        });
        const nodes: SnapshotNode[] = sliced.map(
          ({ frameNodeIndex: _fni, __searchScore: _score, box, ...pub }) => ({
            ...pub,
            role: pub.role ?? implicitRole(pub.tag, pub.type),
            ...(options.remember !== false ? { ref: elementRef(pub.index) } : {}),
            ...(box && !pub.frameId ? { box } : {}),
          }),
        );
        const result = {
          url: top?.url || tab.url || "",
          title: top?.title || tab.title || "",
          nodes,
          totalNodes,
          truncated,
          ...(snapshotId > 0 ? { snapshotId } : {}),
        };
        if (result.url && options.remember !== false) {
          rememberSnapshot(tab.id, { url: result.url, snapshotId, nodes: sliced });
        }
        return {
          ok: true,
          tab: { id: tab.id, url: tab.url, title: tab.title },
          snapshot: result,
        };
      });

    const typeText = (tabId: number | null, args: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const tab = yield* resolveTab(tabId, "type");
        if (!tab?.id) return { ok: false, error: "No agent tab", code: TOOL_CODES.noTab };
        const dialogBlocked = openDialogFailure(tab.id);
        if (dialogBlocked) return dialogBlocked;
        if (isRestrictedUrl(tab.url)) return { ok: false, error: "Restricted URL" };
        if (args.text == null) return { ok: false, error: "text required" };

        let selector = typeof args.selector === "string" ? args.selector : undefined;
        let frameId = typeof args.frameId === "number" ? args.frameId : undefined;
        let snapshotId: number | undefined;
        let frameNodeIndex: number | undefined;
        const nodeIndex = typeof args.nodeIndex === "number" ? args.nodeIndex : undefined;
        if (nodeIndex != null) {
          const resolved = resolveSnapshotHandle(tab, nodeIndex, args.snapshotId);
          if (!resolved.ok) return resolved;
          selector = resolved.handle.selector;
          frameId = resolved.handle.frameId;
          snapshotId = resolved.snapshotId;
          frameNodeIndex = resolved.handle.frameNodeIndex;
        }

        const typeAccess = yield* getAccessState;
        const typeAllowedHosts = effectiveAllowedHosts(typeAccess.settings);
        const typeRestrictFrames = typeAllowedHosts.length > 0;
        if (typeRestrictFrames && frameId != null && frameId !== 0) {
          return { ok: false, error: "Frames are unavailable while a site allowlist is set" };
        }
        const typeBlocked = blockedOriginDescriptors(typeAccess.settings);

        const shouldWatchNav = Boolean(args.submit);
        if (shouldWatchNav) {
          const submitScope = yield* tryCdpScope(tab, "type");
          if (submitScope !== null) {
            yield* cdpTools.ensureAttached(tab.id, submitScope).pipe(Effect.ignore);
          }
        }
        const runTypeScript = Effect.gen(function* () {
          const raced = yield* cdpTools.raceDialog(tab.id!, () =>
            chrome.scripting.executeScript({
              target:
                frameId == null ? { tabId: tab.id! } : { tabId: tab.id!, frameIds: [frameId] },
              args: [
                {
                  text: String(args.text),
                  selector,
                  snapshotId,
                  frameNodeIndex,
                  submit: Boolean(args.submit),
                  append: Boolean(args.append),
                  blocked: typeBlocked,
                  allowedHosts: typeAllowedHosts,
                },
              ],
              func: (opts: {
                text: string;
                selector?: string | undefined;
                snapshotId?: number | undefined;
                frameNodeIndex?: number | undefined;
                submit: boolean;
                append: boolean;
                blocked: readonly BlockedOriginDescriptor[];
                allowedHosts: readonly string[];
              }) => {
                try {
                  const parsed = new URL(location.href);
                  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                    return { ok: false, error: "Cannot run browser tools in a restricted frame." };
                  }
                  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
                  if (
                    host === "chromewebstore.google.com" ||
                    (host === "chrome.google.com" && parsed.pathname.startsWith("/webstore"))
                  ) {
                    return { ok: false, error: "Cannot run browser tools in a restricted frame." };
                  }
                  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
                  const loopback =
                    host === "localhost" ||
                    host.endsWith(".localhost") ||
                    host === "0.0.0.0" ||
                    host === "::1" ||
                    host === "[::1]" ||
                    host === "::ffff:127.0.0.1" ||
                    host === "[::ffff:127.0.0.1]" ||
                    host === "::ffff:7f00:1" ||
                    host === "[::ffff:7f00:1]" ||
                    /^127(?:\.\d{1,3}){3}$/.test(host);
                  for (const item of opts.blocked) {
                    if (parsed.protocol !== item.protocol || port !== item.port) continue;
                    if (host === item.host || (loopback && item.loopback)) {
                      return {
                        ok: false,
                        error: "Cannot run browser tools in a restricted frame.",
                      };
                    }
                  }
                  if (
                    opts.allowedHosts.length > 0 &&
                    !opts.allowedHosts.some(
                      (allowed) => host === allowed || host.endsWith(`.${allowed}`),
                    )
                  ) {
                    return { ok: false, error: "Frame host is outside the configured allowlist." };
                  }
                  const nonTextInputTypes = new Set([
                    "button",
                    "checkbox",
                    "color",
                    "file",
                    "hidden",
                    "image",
                    "radio",
                    "range",
                    "reset",
                    "submit",
                  ]);
                  const isDisabledOrReadOnly = (node: Element): boolean => {
                    if (node.closest?.("[inert]")) return true;
                    const input = node as HTMLInputElement;
                    if (input.disabled === true || input.readOnly === true) return true;
                    if (
                      typeof node.getAttribute === "function" &&
                      (node.getAttribute("aria-disabled") === "true" ||
                        node.getAttribute("aria-readonly") === "true")
                    ) {
                      return true;
                    }
                    try {
                      if (typeof node.matches === "function" && node.matches(":disabled")) {
                        return true;
                      }
                    } catch {
                      /* ignore selector errors in non-DOM test mocks */
                    }
                    return false;
                  };
                  const isTextInput = (node: Element | null): boolean => {
                    if (!node || node === document.body || node === document.documentElement) {
                      return false;
                    }
                    if (isDisabledOrReadOnly(node)) return false;
                    const tag = String(node.tagName || "").toUpperCase();
                    if (tag === "TEXTAREA") return true;
                    if (tag === "INPUT") {
                      const rawType =
                        typeof (node as HTMLInputElement).type === "string"
                          ? (node as HTMLInputElement).type
                          : (node.getAttribute?.("type") ?? "");
                      return !nonTextInputTypes.has(rawType.toLowerCase());
                    }
                    return false;
                  };
                  const isEditable = (node: Element | null): boolean =>
                    isTextInput(node) ||
                    Boolean(
                      node &&
                      node !== document.body &&
                      node !== document.documentElement &&
                      !isDisabledOrReadOnly(node) &&
                      (node as HTMLElement).isContentEditable === true,
                    );
                  let el: Element | null = null;
                  if (opts.snapshotId != null && opts.frameNodeIndex != null) {
                    const store = (
                      globalThis as unknown as {
                        __executorSnapshots?: Map<number, Array<WeakRef<Element> | Element>>;
                      }
                    ).__executorSnapshots;
                    const list = store?.get(opts.snapshotId);
                    if (!list) {
                      return { ok: false, error: "Snapshot handle expired; take a new snapshot" };
                    }
                    {
                      const raw = list[opts.frameNodeIndex];
                      const refEl =
                        raw && typeof (raw as WeakRef<Element>).deref === "function"
                          ? (raw as WeakRef<Element>).deref()
                          : (raw as Element | undefined);
                      if (!refEl || !refEl.isConnected || refEl.ownerDocument !== document) {
                        return {
                          ok: false,
                          error: "Snapshot element was removed from the DOM; take a new snapshot",
                        };
                      }
                      el = refEl;
                    }
                  }
                  if (!el && opts.selector) {
                    el = document.querySelector(opts.selector);
                    if (!el) return { ok: false, error: `Element not found: ${opts.selector}` };
                  } else if (!el) {
                    const active = document.activeElement;
                    el = isEditable(active) ? active : null;
                  }
                  if (!el) return { ok: false, error: "No input focused, click a field first" };
                  if (!isEditable(el)) return { ok: false, error: "Target is not editable" };
                  const htmlEl = el as HTMLElement & { value?: string };
                  htmlEl.focus?.();
                  if (document.activeElement !== htmlEl) {
                    return { ok: false, error: "Target did not receive focus" };
                  }
                  if (isTextInput(el)) {
                    htmlEl.value = opts.append ? `${htmlEl.value ?? ""}${opts.text}` : opts.text;
                    htmlEl.dispatchEvent(new Event("input", { bubbles: true }));
                    htmlEl.dispatchEvent(new Event("change", { bubbles: true }));
                  } else {
                    if (
                      opts.append &&
                      typeof htmlEl.appendChild === "function" &&
                      typeof document.createTextNode === "function"
                    ) {
                      htmlEl.appendChild(document.createTextNode(opts.text));
                    } else {
                      htmlEl.textContent = opts.append
                        ? `${htmlEl.textContent ?? ""}${opts.text}`
                        : opts.text;
                    }
                    htmlEl.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                  if (opts.submit) {
                    const form = htmlEl.closest("form");
                    if (form) {
                      if (typeof form.requestSubmit === "function") form.requestSubmit();
                      else form.submit();
                    } else {
                      htmlEl.dispatchEvent(
                        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
                      );
                    }
                  }
                  return { ok: true, tag: htmlEl.tagName.toLowerCase() };
                } catch (error) {
                  return {
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                  };
                }
              },
            }),
          );
          if (raced.kind === "dialog") {
            return dialogOpenedResult("type", raced.dialog);
          }
          return normalizeScriptResult(raced.value[0]?.result);
        });
        const { value: scriptResult, navigated } = shouldWatchNav
          ? yield* withNavigationWatch(tab.id, runTypeScript)
          : { value: yield* runTypeScript, navigated: false };
        if (navigated) clearSnapshotHandle(tab.id);
        return {
          ...scriptResult,
          tabId: tab.id,
          ...(shouldWatchNav ? { url: yield* settledUrl(tab.id, tab.url ?? "") } : {}),
          ...(navigated ? { navigated: true } : {}),
        };
      }).pipe(Effect.catch((error) => snapshotActionFailure(args, error)));

    const navigate = (tabId: number | null, args: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const url = typeof args.url === "string" ? args.url : "";
        if (!url) return { ok: false, error: "url required" };
        let parsedHost = "";
        try {
          const parsed = new URL(url);
          if (!["http:", "https:"].includes(parsed.protocol)) {
            return { ok: false, error: "Only http(s) URLs are allowed" };
          }
          parsedHost = parsed.hostname;
        } catch {
          return { ok: false, error: "Only http(s) URLs are allowed" };
        }
        const access = yield* getAccessState;
        if (isExecutorOrigin(url, access.settings)) {
          return {
            ok: false,
            error: "Cannot open the connected server itself.",
            code: TOOL_CODES.hostNotAllowed,
          };
        }
        if (
          access.settings.accessMode === "limited" &&
          !hostAllowed(
            url,
            access.settings.allowedHosts,
            access.settings.allowedHostsConfigured === true,
          )
        ) {
          return {
            ok: false,
            error: `Host is outside the configured access scope: ${parsedHost}`,
            code: TOOL_CODES.hostNotAllowed,
          };
        }

        // A blocked landing must not leave the tab sitting on the Executor page: close a tab
        // this call created, and send a tab that already existed to about:blank.
        const checkLandedUrl = (
          targetTabId: number | undefined,
          fallbackUrl: string,
          disposal: "close" | "blank",
        ) =>
          Effect.gen(function* () {
            const tab =
              targetTabId != null
                ? yield* Effect.tryPromise({
                    try: () => chrome.tabs.get(targetTabId),
                    catch: () => null,
                  }).pipe(Effect.catch(() => Effect.succeed(null)))
                : null;
            if (typeof tab?.url === "string" && tab.url.startsWith("chrome-error://")) {
              return {
                ok: false as const,
                error: `Navigation failed to load ${fallbackUrl} (browser error page)`,
                code: TOOL_CODES.failed,
              };
            }
            const rawCandidates = [tab?.url, tab?.pendingUrl, fallbackUrl].filter(
              (candidate): candidate is string =>
                typeof candidate === "string" && candidate.length > 0,
            );
            const landedRestricted = rawCandidates.some((candidate) =>
              isExecutorOrigin(candidate, access.settings),
            );
            if (!landedRestricted) return null;
            if (targetTabId != null) {
              yield* cdpTools.detachTab(targetTabId).pipe(Effect.ignore);
              clearSnapshotHandle(targetTabId);
              yield* Effect.tryPromise({
                try: async () => {
                  if (disposal === "close") await chrome.tabs.remove(targetTabId);
                  else await chrome.tabs.update(targetTabId, { url: "about:blank" });
                },
                catch: () => undefined,
              }).pipe(Effect.ignore);
            }
            return {
              ok: false as const,
              error: "The page redirected to a protected Tank page.",
              code: TOOL_CODES.hostNotAllowed,
            };
          });

        const reuseBlankGroupTab = (targetUrl: string, makeActive: boolean) =>
          Effect.gen(function* () {
            const agent = yield* listAgentTabs();
            if (agent.length !== 1) return null;
            const sole = agent[0];
            if (!sole || (sole.url !== "" && sole.url !== "about:blank")) return null;
            clearSnapshotHandle(sole.id);
            const { navigated } = yield* withNavigationWatch(
              sole.id,
              Effect.tryPromise({
                try: () =>
                  chrome.tabs.update(
                    sole.id,
                    makeActive ? { url: targetUrl, active: true } : { url: targetUrl },
                  ),
                catch: (error) => (error instanceof Error ? error : new Error(String(error))),
              }),
            );
            const finalUrl = navigated ? yield* settledUrl(sole.id, targetUrl) : targetUrl;
            const blocked = yield* checkLandedUrl(sole.id, finalUrl, "blank");
            if (blocked) return blocked;
            return {
              ok: true as const,
              tab: {
                id: sole.id,
                url: finalUrl,
              },
            };
          }).pipe(Effect.catch(() => Effect.succeed(null)));

        const active = args.active !== false;
        if (args.newTab) {
          const reused = yield* reuseBlankGroupTab(url, active);
          if (reused) return reused;
          const created = yield* Effect.tryPromise({
            try: () => chrome.tabs.create({ url, active }),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          });
          if (created.id != null) {
            yield* ensureAgentTabGroup([created.id]);
            clearSnapshotHandle(created.id);
            yield* settleTab(created.id);
          }
          const finalUrl = created.id != null ? yield* settledUrl(created.id, url) : url;
          const blocked = yield* checkLandedUrl(created.id, finalUrl, "close");
          if (blocked) return blocked;
          return {
            ok: true,
            tab: {
              id: created.id,
              url: finalUrl,
            },
          };
        }

        const tab = yield* resolveTab(tabId, "navigate");
        if (!tab?.id) {
          if (tabId != null) {
            return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
          }
          const reused = yield* reuseBlankGroupTab(url, active);
          if (reused) return reused;
          const created = yield* Effect.tryPromise({
            try: () => chrome.tabs.create({ url, active }),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          });
          if (created.id != null) {
            yield* ensureAgentTabGroup([created.id]);
            clearSnapshotHandle(created.id);
            yield* settleTab(created.id);
          }
          const finalUrl = created.id != null ? yield* settledUrl(created.id, url) : url;
          const blocked = yield* checkLandedUrl(created.id, finalUrl, "close");
          if (blocked) return blocked;
          return {
            ok: true,
            tab: {
              id: created.id,
              url: finalUrl,
            },
          };
        }

        clearSnapshotHandle(tab.id);
        const { navigated } = yield* withNavigationWatch(
          tab.id,
          Effect.tryPromise({
            try: () => chrome.tabs.update(tab.id!, { url }),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),
        );
        const finalUrl = navigated ? yield* settledUrl(tab.id, url) : url;
        const blocked = yield* checkLandedUrl(tab.id, finalUrl, "blank");
        if (blocked) return blocked;
        return {
          ok: true,
          tab: {
            id: tab.id,
            url: finalUrl,
          },
        };
      });

    /** The size of the page, without a look at what is on it. */
    const viewportOf = (tabId: number) =>
      Effect.tryPromise({
        try: () => chrome.scripting.executeScript({ target: { tabId }, func: readViewport }),
        catch: () => null,
      }).pipe(
        Effect.map((frames) => frames[0]?.result ?? null),
        Effect.catch(() => Effect.succeed(null)),
      );

    /** The answers of every frame, or null when the page can't be looked at. */
    const inspectPage = (tabId: number, points: readonly Point[] = []) =>
      Effect.gen(function* () {
        const settings = yield* settingsStore.getSettings();
        const frames = yield* Effect.tryPromise({
          try: () =>
            chrome.scripting.executeScript({
              target: { tabId, allFrames: true },
              args: [[...points]],
              func: inspectFrame,
            }),
          catch: () => null,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        return (
          frames?.map(({ result }): FrameFacts | null =>
            result
              ? {
                  ...result,
                  blocked: isExecutorOrigin(result.origin, settings),
                  excluded: isExcludedUrl(result.origin, settings.sessionSync.excludedDomains),
                }
              : null,
          ) ?? null
        );
      });

    /** Why a picture of this tab must not be given to an agent. Null: it may. */
    const screenshotBlock = (tab: chrome.tabs.Tab, as: "screenshot" | "pdf" = "screenshot") =>
      Effect.gen(function* () {
        const settings = yield* settingsStore.getSettings();
        const error = screenshotRefusal({
          as,
          excluded: [tab.url, tab.pendingUrl].some((url) =>
            isExcludedUrl(url, settings.sessionSync.excludedDomains),
          ),
          allowSensitive: settings.allowSensitiveScreenshots,
          frames: yield* inspectPage(tab.id!),
        });
        return error === null
          ? null
          : { ok: false as const, error, code: TOOL_CODES.screenshotBlocked };
      });

    const screenshot = (tabId: number | null, args: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        if (args.format !== undefined && args.format !== "jpeg" && args.format !== "png") {
          return {
            ok: false,
            error: `Unsupported screenshot format "${String(args.format)}". Use "jpeg" or "png".`,
          };
        }
        if (args.quality !== undefined) {
          const q = Number(args.quality);
          if (!Number.isFinite(q) || q < 1 || q > 100) {
            return { ok: false, error: "screenshot quality must be between 1 and 100" };
          }
        }
        const tab = yield* resolveTab(tabId, "screenshot");
        if (!tab?.windowId || tab.id == null) {
          return { ok: false, error: "No tab window", code: TOOL_CODES.noTab };
        }
        const dialogBlocked = openDialogFailure(tab.id);
        if (dialogBlocked) return dialogBlocked;
        const targetTabId = tab.id;
        const targetWindowId = tab.windowId;
        if (isRestrictedUrl(tab.url)) return { ok: false, error: "Restricted URL" };

        const verifyActiveTarget = Effect.gen(function* () {
          const [active] = yield* Effect.tryPromise({
            try: () => chrome.tabs.query({ active: true, windowId: targetWindowId }),
            catch: () => [] as chrome.tabs.Tab[],
          }).pipe(Effect.catch(() => Effect.succeed([] as chrome.tabs.Tab[])));
          if (!active || active.id !== targetTabId) return null;
          if (isRestrictedUrl(active.url)) return null;
          const groupId = yield* getOwnedGroupId;
          const permitted = yield* assertToolAccess({
            tool: "screenshot",
            tab: active,
            groupId,
          }).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          );
          return permitted ? active : null;
        });

        const requestedFormat = args.format === "png" ? "png" : "jpeg";
        const requestedQuality = args.quality !== undefined ? Math.round(Number(args.quality)) : 55;
        const [previouslyActive] = yield* Effect.tryPromise({
          try: () => chrome.tabs.query({ active: true, windowId: targetWindowId }),
          catch: () => [] as chrome.tabs.Tab[],
        }).pipe(Effect.catch(() => Effect.succeed([] as chrome.tabs.Tab[])));
        const restoreTabId =
          previouslyActive?.id != null && previouslyActive.id !== targetTabId
            ? previouslyActive.id
            : null;

        yield* Effect.tryPromise({
          try: () => chrome.tabs.update(targetTabId, { active: true }),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });

        const runCapture = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const wait = Math.max(0, TOOL_CAPTURE_GAP_MS - (now - lastToolCaptureAt));
          yield* delay(wait > 0 ? wait : 100);
          lastToolCaptureAt = yield* Clock.currentTimeMillis;

          const captureVerified = Effect.gen(function* () {
            const before = yield* verifyActiveTarget;
            if (!before) {
              return {
                ok: false as const,
                error: "Active tab changed or left access scope before screenshot capture",
                code: ACCESS_CODES.outsideGroup,
              };
            }
            // Right before the picture: a field may have taken the focus since the call began.
            const privacyBlock = yield* screenshotBlock(before);
            if (privacyBlock) return privacyBlock;
            const dataUrl = yield* Effect.tryPromise({
              try: () =>
                chrome.tabs.captureVisibleTab(
                  targetWindowId,
                  requestedFormat === "png"
                    ? { format: "png" }
                    : { format: "jpeg", quality: requestedQuality },
                ),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
            const after = yield* verifyActiveTarget;
            if (!after || (before.url && after.url && after.url !== before.url)) {
              return {
                ok: false as const,
                error: "Active tab changed or left access scope during screenshot capture",
                code: ACCESS_CODES.outsideGroup,
              };
            }
            return {
              ok: true as const,
              tab: { id: after.id, url: after.url, title: after.title },
              dataUrl,
              bytes: base64ByteLength(dataUrl),
              mime: requestedFormat === "png" ? "image/png" : "image/jpeg",
            };
          });

          return yield* captureVerified.pipe(
            Effect.catch((error) => {
              if (/MAX_CAPTURE|quota|exceeds/i.test(error.message)) {
                return Effect.gen(function* () {
                  yield* delay(TOOL_CAPTURE_GAP_MS);
                  lastToolCaptureAt = yield* Clock.currentTimeMillis;
                  return yield* captureVerified;
                });
              }
              return Effect.fail(error);
            }),
          );
        });

        return yield* runCapture.pipe(
          Effect.ensuring(
            restoreTabId != null
              ? Effect.tryPromise({
                  try: () => chrome.tabs.update(restoreTabId, { active: true }),
                  catch: () => undefined,
                }).pipe(Effect.ignore)
              : Effect.void,
          ),
        );
      });

    const domAction = (tabId: number | null, action: string, args: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const tab = yield* resolveTab(tabId, action);
        if (!tab?.id) return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
        const dialogBlocked = openDialogFailure(tab.id);
        if (dialogBlocked) return dialogBlocked;
        if (isRestrictedUrl(tab.url)) return { ok: false, error: "Restricted URL" };

        if (action === "press") {
          if (tab.active === false) {
            return {
              ok: false,
              error:
                "press requires the tab to be active; call tabs.activate first, or use type to edit a field in the background.",
            };
          }
          if (typeof args.key !== "string" || args.key.length === 0) {
            return { ok: false, error: "press requires a non-empty key" };
          }
          const validNamedKeys = new Set([
            "Enter",
            "Backspace",
            "Tab",
            "Escape",
            "Delete",
            "Insert",
            "ArrowUp",
            "ArrowDown",
            "ArrowLeft",
            "ArrowRight",
            "Home",
            "End",
            "PageUp",
            "PageDown",
            "Space",
            "Control",
            "Shift",
            "Alt",
            "Meta",
            "CapsLock",
            "F1",
            "F2",
            "F3",
            "F4",
            "F5",
            "F6",
            "F7",
            "F8",
            "F9",
            "F10",
            "F11",
            "F12",
          ]);
          if (Array.from(args.key).length > 1 && !validNamedKeys.has(args.key)) {
            return { ok: false, error: `Unknown key "${args.key}"` };
          }
        }
        if (
          action === "scroll" &&
          args.selector == null &&
          args.nodeIndex == null &&
          args.x == null &&
          args.y == null &&
          args.deltaX == null &&
          args.deltaY == null
        ) {
          return {
            ok: false,
            error: "scroll requires selector, nodeIndex, x, y, deltaX, or deltaY",
          };
        }
        if (
          ["click", "hover", "dblclick"].includes(action) &&
          (args.x != null) !== (args.y != null)
        ) {
          return { ok: false, error: "Both x and y coordinates must be provided together" };
        }

        let target: Record<string, unknown> = args;
        if (typeof args.nodeIndex === "number") {
          const resolved = resolveSnapshotHandle(tab, args.nodeIndex, args.snapshotId);
          if (!resolved.ok) return resolved;
          target = {
            ...args,
            selector: resolved.handle.selector,
            __snapshotId: resolved.snapshotId,
            __frameNodeIndex: resolved.handle.frameNodeIndex,
            ...(resolved.handle.frameId != null ? { frameId: resolved.handle.frameId } : {}),
          };
        }

        const hasTarget =
          (typeof target.selector === "string" && target.selector.trim().length > 0) ||
          (typeof target.x === "number" && typeof target.y === "number");
        if (
          ["click", "hover", "dblclick", "focus", "select", "check", "upload"].includes(action) &&
          !hasTarget
        ) {
          return {
            ok: false,
            error: `${action} requires selector or nodeIndex${["click", "hover", "dblclick"].includes(action) ? " (or x and y coordinates)" : ""}`,
          };
        }

        const actionAccess = yield* getAccessState;
        const actionAllowedHosts = effectiveAllowedHosts(actionAccess.settings);
        const actionRestrictFrames = actionAllowedHosts.length > 0;
        const rawFrameId = typeof target.frameId === "number" ? target.frameId : undefined;
        if (actionRestrictFrames && rawFrameId != null && rawFrameId !== 0) {
          return { ok: false, error: "Frames are unavailable while a site allowlist is set" };
        }
        const frameId = rawFrameId;
        const scriptTarget =
          frameId == null ? { tabId: tab.id } : { tabId: tab.id, frameIds: [frameId] };
        const actionBlocked = blockedOriginDescriptors(actionAccess.settings);
        const shouldWatchNav = ["click", "press", "dblclick"].includes(action);
        const permittedCdpScope =
          shouldWatchNav || (action === "hover" && tab.active !== false)
            ? yield* tryCdpScope(tab, action)
            : null;
        const cdpScope =
          tab.active !== false && (frameId == null || frameId === 0) ? permittedCdpScope : null;
        if (shouldWatchNav && permittedCdpScope !== null && cdpScope === null) {
          yield* cdpTools.ensureAttached(tab.id, permittedCdpScope).pipe(Effect.ignore);
        }
        const runScript = Effect.gen(function* () {
          const raced = yield* cdpTools.raceDialog(tab.id!, () =>
            chrome.scripting.executeScript({
              target: scriptTarget,
              args: [
                action,
                { ...target, __useCdp: cdpScope !== null },
                actionBlocked,
                actionAllowedHosts,
              ],
              func: (
                kind: string,
                opts: Record<string, unknown>,
                blocked: readonly BlockedOriginDescriptor[],
                allowedHosts: readonly string[],
              ) => {
                try {
                  const parsed = new URL(location.href);
                  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                    return {
                      ok: false,
                      error: "Cannot run browser tools in a restricted frame.",
                    };
                  }
                  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
                  if (
                    host === "chromewebstore.google.com" ||
                    (host === "chrome.google.com" && parsed.pathname.startsWith("/webstore"))
                  ) {
                    return {
                      ok: false,
                      error: "Cannot run browser tools in a restricted frame.",
                    };
                  }
                  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
                  const loopback =
                    host === "localhost" ||
                    host.endsWith(".localhost") ||
                    host === "0.0.0.0" ||
                    host === "::1" ||
                    host === "[::1]" ||
                    host === "::ffff:127.0.0.1" ||
                    host === "[::ffff:127.0.0.1]" ||
                    host === "::ffff:7f00:1" ||
                    host === "[::ffff:7f00:1]" ||
                    /^127(?:\.\d{1,3}){3}$/.test(host);
                  for (const item of blocked) {
                    if (parsed.protocol !== item.protocol || port !== item.port) continue;
                    if (host === item.host || (loopback && item.loopback)) {
                      return {
                        ok: false,
                        error: "Cannot run browser tools in a restricted frame.",
                      };
                    }
                  }
                  if (
                    allowedHosts.length > 0 &&
                    !allowedHosts.some(
                      (allowed) => host === allowed || host.endsWith(`.${allowed}`),
                    )
                  ) {
                    return {
                      ok: false,
                      error: "Frame host is outside the configured allowlist.",
                    };
                  }
                } catch {
                  return { ok: false, error: "Cannot run browser tools in a restricted frame." };
                }
                try {
                  const useCdp = opts.__useCdp === true;
                  const hasExplicitSelector =
                    typeof opts.selector === "string" && opts.selector.trim().length > 0;
                  let el: Element | null = null;
                  if (
                    typeof opts.__snapshotId === "number" &&
                    typeof opts.__frameNodeIndex === "number"
                  ) {
                    const store = (
                      globalThis as unknown as {
                        __executorSnapshots?: Map<number, Array<WeakRef<Element> | Element>>;
                      }
                    ).__executorSnapshots;
                    const list = store?.get(opts.__snapshotId);
                    if (!list) {
                      return { ok: false, error: "Snapshot handle expired; take a new snapshot" };
                    }
                    {
                      const raw = list[opts.__frameNodeIndex];
                      const refEl =
                        raw && typeof (raw as WeakRef<Element>).deref === "function"
                          ? (raw as WeakRef<Element>).deref()
                          : (raw as Element | undefined);
                      if (!refEl || !refEl.isConnected || refEl.ownerDocument !== document) {
                        return {
                          ok: false,
                          error: "Snapshot element was removed from the DOM; take a new snapshot",
                        };
                      }
                      el = refEl;
                    }
                  }
                  if (!el && hasExplicitSelector) {
                    el = document.querySelector(opts.selector as string);
                  }
                  if (hasExplicitSelector && !el) {
                    return { ok: false, error: "Element not found" };
                  }
                  if (
                    !el &&
                    kind !== "scroll" &&
                    typeof opts.x === "number" &&
                    typeof opts.y === "number"
                  ) {
                    el = document.elementFromPoint(opts.x, opts.y);
                  }
                  if (!el && !["press", "scroll"].includes(kind)) {
                    return { ok: false, error: "Element not found" };
                  }
                  const htmlEl = el as HTMLElement | null;
                  if (kind === "focus") htmlEl?.focus();
                  if (["click", "hover", "dblclick"].includes(kind) && htmlEl) {
                    const explicitPoint = typeof opts.x === "number" && typeof opts.y === "number";
                    // A coordinate is already relative to the current viewport. Scrolling would
                    // change the caller's target, so only scroll element-based requests.
                    if (!explicitPoint) {
                      htmlEl.scrollIntoView?.({ block: "center", inline: "center" });
                    }
                    const clientRects =
                      typeof htmlEl.getClientRects === "function"
                        ? Array.from(htmlEl.getClientRects()).filter(
                            (r) => r.width > 0 && r.height > 0,
                          )
                        : [];
                    const boundingRect = htmlEl.getBoundingClientRect?.();
                    const rects =
                      clientRects.length > 0
                        ? clientRects
                        : boundingRect && boundingRect.width > 0 && boundingRect.height > 0
                          ? [boundingRect]
                          : [];
                    const points = explicitPoint
                      ? [{ x: Number(opts.x), y: Number(opts.y) }]
                      : rects.map((r) => ({
                          x: Math.round(r.x + r.width / 2),
                          y: Math.round(r.y + r.height / 2),
                        }));
                    const hitsTarget = (hit: Element | null): boolean =>
                      Boolean(
                        hit &&
                        (hit === el ||
                          el!.contains(hit) ||
                          (hit as HTMLLabelElement).control === el ||
                          (el as HTMLLabelElement).control === hit),
                      );
                    let point: { x: number; y: number } | undefined;
                    let obscurer: Element | null = null;
                    if (typeof document.elementFromPoint === "function") {
                      for (const candidate of points) {
                        const hit = document.elementFromPoint(candidate.x, candidate.y);
                        if (hitsTarget(hit)) {
                          point = candidate;
                          break;
                        }
                        if (hit && !obscurer) obscurer = hit;
                      }
                    } else if (!useCdp) {
                      point = points[0];
                    }
                    if (!point && (useCdp || rects.length > 0 || explicitPoint)) {
                      if (obscurer) {
                        return {
                          ok: false,
                          error: `Element is obscured at click point by <${obscurer.tagName.toLowerCase()}${obscurer.id ? `#${obscurer.id}` : ""}>`,
                        };
                      }
                      return { ok: false, error: "Element is not visible at the requested point" };
                    }
                    const cx = point?.x ?? 0;
                    const cy = point?.y ?? 0;
                    const result = {
                      ok: true,
                      tag: htmlEl.tagName.toLowerCase(),
                      ...(kind === "click"
                        ? { text: (htmlEl.innerText || "").trim().slice(0, 80) }
                        : {}),
                    };
                    if (useCdp) return { ...result, cx, cy };
                    const eventInit = { bubbles: true, cancelable: true, clientX: cx, clientY: cy };
                    if (kind === "hover") {
                      for (const type of [
                        "pointerover",
                        "mouseover",
                        "pointerenter",
                        "mouseenter",
                      ]) {
                        htmlEl.dispatchEvent(new MouseEvent(type, eventInit));
                      }
                    } else if (kind === "dblclick") {
                      htmlEl.dispatchEvent(new MouseEvent("dblclick", { ...eventInit, detail: 2 }));
                    } else {
                      htmlEl.focus?.();
                      if (typeof htmlEl.dispatchEvent === "function") {
                        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
                          const Constructor = type.startsWith("pointer")
                            ? globalThis.PointerEvent
                            : globalThis.MouseEvent;
                          if (typeof Constructor === "function")
                            htmlEl.dispatchEvent(new Constructor(type, eventInit));
                        }
                      }
                      htmlEl.click();
                    }
                    return result;
                  }
                  if (kind === "press") {
                    const wasFocused = document.activeElement === htmlEl;
                    if (htmlEl) {
                      if (htmlEl.closest?.("[inert]") || htmlEl.matches?.(":disabled")) {
                        return { ok: false, error: "Target cannot receive focus" };
                      }
                      htmlEl.focus?.();
                      if (document.activeElement !== htmlEl) {
                        return { ok: false, error: "Target did not receive focus" };
                      }
                    }
                    if (useCdp) {
                      if (htmlEl) {
                        if (
                          !wasFocused &&
                          (htmlEl instanceof HTMLInputElement ||
                            htmlEl instanceof HTMLTextAreaElement) &&
                          typeof htmlEl.setSelectionRange === "function"
                        ) {
                          try {
                            const end = htmlEl.value.length;
                            htmlEl.setSelectionRange(end, end);
                          } catch {
                            /* non-text input types do not support setSelectionRange */
                          }
                        }
                      }
                      return {
                        ok: true,
                        tag: (
                          htmlEl ?? (document.activeElement as HTMLElement | null)
                        )?.tagName?.toLowerCase(),
                      };
                    }
                    const keyTarget =
                      htmlEl ?? (document.activeElement as HTMLElement | null) ?? document.body;
                    const modifiers = Array.isArray(opts.modifiers)
                      ? (opts.modifiers as string[])
                      : [];
                    const key = String(opts.key ?? "");
                    const init: KeyboardEventInit = {
                      key,
                      code: key,
                      bubbles: true,
                      cancelable: true,
                      altKey: modifiers.includes("Alt"),
                      ctrlKey: modifiers.includes("Control"),
                      metaKey: modifiers.includes("Meta"),
                      shiftKey: modifiers.includes("Shift"),
                    };
                    const allowed = keyTarget.dispatchEvent(new KeyboardEvent("keydown", init));
                    keyTarget.dispatchEvent(new KeyboardEvent("keyup", init));
                    if (
                      key === "Enter" &&
                      allowed !== false &&
                      String(keyTarget.tagName || "").toUpperCase() !== "TEXTAREA"
                    ) {
                      keyTarget.closest?.("form")?.requestSubmit?.();
                    }
                  }
                  if (kind === "select") {
                    if (!(el instanceof HTMLSelectElement)) {
                      return { ok: false, error: "Target is not a select" };
                    }
                    const requested = Array.isArray(opts.values)
                      ? (opts.values as unknown[]).map((v) => String(v))
                      : [];
                    if (requested.length === 0 && !el.multiple) {
                      return { ok: false, error: "select requires at least one value" };
                    }
                    if (!el.multiple && requested.length > 1) {
                      return {
                        ok: false,
                        error: "Single-select only accepts one value",
                      };
                    }
                    const options = Array.from(el.options);
                    const matched = new Set<HTMLOptionElement>();
                    for (const want of requested) {
                      const found =
                        options.find((opt) => opt.value === want) ??
                        options.find((opt) => (opt.textContent || "").trim() === want);
                      if (!found) {
                        return { ok: false, error: `Option not found: ${want}` };
                      }
                      let isDisabled = found.disabled;
                      if (!isDisabled && typeof found.closest === "function") {
                        isDisabled = Boolean(found.closest("optgroup[disabled]"));
                      }
                      if (!isDisabled && typeof found.matches === "function") {
                        try {
                          isDisabled = found.matches(":disabled");
                        } catch {
                          /* ignore selector mock errors */
                        }
                      }
                      if (isDisabled) {
                        return { ok: false, error: `Option is disabled: ${want}` };
                      }
                      matched.add(found);
                    }
                    for (const option of options) option.selected = matched.has(option);
                    el.dispatchEvent(new Event("input", { bubbles: true }));
                    el.dispatchEvent(new Event("change", { bubbles: true }));
                    return {
                      ok: true,
                      tag: el.tagName.toLowerCase(),
                      values: Array.from(el.selectedOptions, (opt) => opt.value),
                    };
                  }
                  if (kind === "check") {
                    if (
                      !(el instanceof HTMLInputElement) ||
                      !["checkbox", "radio"].includes(el.type)
                    ) {
                      return { ok: false, error: "Target is not a checkbox or radio" };
                    }
                    const desired = opts.checked === undefined ? true : Boolean(opts.checked);
                    if (el.type === "radio" && !desired && el.checked) {
                      return {
                        ok: false,
                        error:
                          "Radio buttons cannot be unchecked directly; select a different radio option instead.",
                        checked: true,
                      };
                    }
                    if (el.checked !== desired) el.click();
                    if (el.checked !== desired) {
                      return {
                        ok: false,
                        error: `Checkbox or radio did not reach the requested state (checked=${el.checked})`,
                        checked: Boolean(el.checked),
                      };
                    }
                    return {
                      ok: true,
                      tag: el.tagName.toLowerCase(),
                      checked: Boolean(el.checked),
                    };
                  }
                  if (kind === "scroll") {
                    const hasOffsets =
                      opts.x != null ||
                      opts.y != null ||
                      opts.deltaX != null ||
                      opts.deltaY != null;
                    if (el && !hasOffsets) {
                      (el as HTMLElement).scrollIntoView?.({
                        block: "center",
                        inline: "center",
                      });
                    }
                    const scroller = el ?? document.scrollingElement;
                    if (scroller && hasOffsets) {
                      if (opts.x != null || opts.y != null) {
                        scroller.scrollTo({
                          left: opts.x != null ? Number(opts.x) || 0 : scroller.scrollLeft || 0,
                          top: opts.y != null ? Number(opts.y) || 0 : scroller.scrollTop || 0,
                          behavior: "instant",
                        });
                      } else {
                        scroller.scrollBy({
                          left: Number(opts.deltaX) || 0,
                          top: Number(opts.deltaY) || 0,
                          behavior: "instant",
                        });
                      }
                    }
                    return {
                      ok: true,
                      tag: scroller?.tagName?.toLowerCase(),
                      scrollLeft: scroller?.scrollLeft ?? 0,
                      scrollTop: scroller?.scrollTop ?? 0,
                      scrollWidth: scroller?.scrollWidth ?? 0,
                      scrollHeight: scroller?.scrollHeight ?? 0,
                    };
                  }
                  if (kind === "upload") {
                    if (!(el instanceof HTMLInputElement) || el.type !== "file") {
                      return { ok: false, error: "Target is not a file input" };
                    }
                    const files = Array.isArray(opts.files)
                      ? (opts.files as Array<{
                          name: string;
                          dataBase64: string;
                          mimeType?: string;
                        }>)
                      : [];
                    if (!el.multiple && files.length > 1) {
                      return {
                        ok: false,
                        error: "File input does not accept multiple files",
                      };
                    }
                    const inferMime = (filename: string): string => {
                      const ext = filename.toLowerCase().split(".").pop() ?? "";
                      const byExt: Record<string, string> = {
                        txt: "text/plain",
                        html: "text/html",
                        htm: "text/html",
                        css: "text/css",
                        js: "text/javascript",
                        mjs: "text/javascript",
                        json: "application/json",
                        csv: "text/csv",
                        xml: "application/xml",
                        pdf: "application/pdf",
                        png: "image/png",
                        jpg: "image/jpeg",
                        jpeg: "image/jpeg",
                        gif: "image/gif",
                        webp: "image/webp",
                        svg: "image/svg+xml",
                        zip: "application/zip",
                      };
                      return byExt[ext] ?? "application/octet-stream";
                    };
                    const transfer = new DataTransfer();
                    for (const item of files) {
                      if (typeof item.name !== "string" || item.name.trim().length === 0) {
                        return { ok: false, error: "Upload file requires a non-empty name" };
                      }
                      if (/[\\/]/.test(item.name)) {
                        return {
                          ok: false,
                          error: "Upload filename must not contain path separators",
                        };
                      }
                      const raw = atob(item.dataBase64);
                      const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
                      transfer.items.add(
                        new File([bytes], item.name, {
                          type: item.mimeType?.trim() || inferMime(item.name),
                        }),
                      );
                    }
                    el.files = transfer.files;
                    el.dispatchEvent(new Event("input", { bubbles: true }));
                    el.dispatchEvent(new Event("change", { bubbles: true }));
                  }
                  return { ok: true, tag: el?.tagName?.toLowerCase() };
                } catch (error) {
                  return {
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                  };
                }
              },
            }),
          );
          if (raced.kind === "dialog") {
            return dialogOpenedResult(action, raced.dialog);
          }
          const scriptResult = normalizeScriptResult(raced.value[0]?.result);
          if (cdpScope !== null && scriptResult.ok === true) {
            if (action === "click" || action === "hover" || action === "dblclick") {
              const cx = Number(scriptResult.cx);
              const cy = Number(scriptResult.cy);
              let openedDialog:
                | { readonly type?: string | undefined; readonly message: string }
                | undefined;
              if (Number.isFinite(cx) && Number.isFinite(cy)) {
                const mouseRes = yield* cdpTools.dispatchMouse(tab.id!, action, cx, cy, cdpScope);
                openedDialog = mouseRes.dialog;
              }
              const { cx: _cx, cy: _cy, ...clean } = scriptResult;
              return openedDialog
                ? { ...clean, ...dialogOpenedResult(action, openedDialog) }
                : clean;
            }
            if (action === "press") {
              const modifiers = Array.isArray(args.modifiers)
                ? (args.modifiers as unknown[]).map((m) => String(m))
                : [];
              const keyRes = yield* cdpTools.dispatchKey(
                tab.id!,
                String(args.key),
                modifiers,
                cdpScope,
              );
              if (keyRes.dialog) {
                return { ...scriptResult, ...dialogOpenedResult("press", keyRes.dialog) };
              }
            }
          }
          return scriptResult;
        });

        const { value: scriptResult, navigated } = shouldWatchNav
          ? yield* withNavigationWatch(tab.id, runScript)
          : { value: yield* runScript, navigated: false };
        if (navigated) clearSnapshotHandle(tab.id);
        const files = Array.isArray(args.files)
          ? (args.files as Array<{ name?: string }>).map((file) => file.name)
          : [];
        return {
          ...scriptResult,
          tabId: tab.id,
          ...(shouldWatchNav ? { url: yield* settledUrl(tab.id, tab.url ?? "") } : {}),
          ...(navigated ? { navigated: true } : {}),
          ...(action === "upload" ? { files } : {}),
        };
      }).pipe(Effect.catch((error) => snapshotActionFailure(args, error)));

    /** Trusted input at coordinates or to whatever has the focus. Only with Developer tools on. */
    const visualAction = (
      tabId: number | null,
      tool: VisualTool,
      args: Record<string, unknown> = {},
    ) =>
      Effect.gen(function* () {
        const parsed = parseVisualAction(tool, args);
        if (!parsed.ok) return parsed;
        const action = parsed.value;
        const tab = yield* resolveTab(tabId, tool);
        if (!tab?.id) return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
        const groupId = yield* getOwnedGroupId;
        const access = yield* assertToolAccess({ tool, tab, groupId, advanced: true });
        const dialogBlocked = openDialogFailure(tab.id);
        if (dialogBlocked) return dialogBlocked;
        if (tab.active === false) {
          return {
            ok: false,
            error: `${tool} requires the tab to be active; call tabs.activate first`,
          };
        }

        const space = action.tool === "hotkey" ? "css" : (action.input.space ?? "css");
        const unseen = { ok: false, error: "Could not look at the page first" };
        const points: Point[] = [];
        let viewport: FrameFacts["viewport"] | null = null;
        if (action.points.length > 0) {
          viewport = yield* viewportOf(tab.id);
          if (!viewport) return unseen;
          for (const point of action.points) {
            const placed = toViewportPoint(point, space, viewport);
            if (!placed.ok) return placed;
            points.push(placed.value);
          }
        }
        const frames = yield* inspectPage(tab.id, points);
        const top = frames?.find((frame) => frame?.top);
        if (!frames || !top) return unseen;
        if (
          viewport &&
          (top.viewport.width !== viewport.width || top.viewport.height !== viewport.height)
        ) {
          return { ok: false, error: "The page changed its size. Take a new screenshot first." };
        }
        // Input goes to whatever lies there, so an embedded page needs the same permission as a tab.
        const intoFrame = action.tool === "hotkey" ? top.focusInFrame : top.onFrame.some(Boolean);
        if (intoFrame && effectiveAllowedHosts(access.settings).length > 0) {
          return {
            ok: false,
            error: "Frames are unavailable while a site allowlist is set",
            code: ACCESS_CODES.hostNotAllowed,
          };
        }
        if (intoFrame && frames.some((frame) => frame?.blocked)) {
          return {
            ok: false,
            error: "Cannot run browser tools in a restricted frame.",
            code: ACCESS_CODES.hostNotAllowed,
          };
        }

        const scope = yield* tryCdpScope(tab, tool);
        if (!scope) {
          return {
            ok: false,
            error: "Chrome debugger API is unavailable",
            code: TOOL_CODES.failed,
          };
        }
        const dispatch =
          action.tool === "hotkey"
            ? cdpTools.dispatchKey(tab.id, action.hotkey.key, action.hotkey.modifiers, scope)
            : cdpTools.dispatchGesture(
                tab.id,
                action.tool === "clickAt"
                  ? ({
                      kind: "click",
                      at: points[0]!,
                      button: action.input.button ?? "left",
                      clicks: action.input.clicks ?? 1,
                    } satisfies PointerGesture)
                  : ({ kind: "drag", from: points[0]!, to: points[1]! } satisfies PointerGesture),
                scope,
              );
        const { value, navigated } = yield* withNavigationWatch(
          tab.id,
          dispatch.pipe(
            Effect.map(({ dialog }) =>
              dialog ? dialogOpenedResult(tool, dialog) : { ok: true as const },
            ),
          ),
        );
        if (navigated) clearSnapshotHandle(tab.id);
        return {
          ...value,
          tabId: tab.id,
          url: yield* settledUrl(tab.id, tab.url ?? ""),
          ...(navigated ? { navigated: true } : {}),
        };
      });

    /** A refused picture does not cost the agent the snapshot itself. */
    const snapshotWithScreenshot = (tabId: number | null, args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const result = yield* takeSnapshot(tabId, args);
        if (!result.ok || args.screenshot !== true) return result;
        const { tab } = result as { tab: { id: number } };
        const picture = (yield* screenshot(tab.id, {
          ...(args.format !== undefined ? { format: args.format } : {}),
          ...(args.quality !== undefined ? { quality: args.quality } : {}),
        })) as Record<string, unknown>;
        return picture.ok === true
          ? {
              ...result,
              screenshot: { dataUrl: picture.dataUrl, mime: picture.mime, bytes: picture.bytes },
            }
          : { ...result, screenshotError: { error: picture.error, code: picture.code } };
      });

    const historyAction = (
      tabId: number | null,
      action: "back" | "forward" | "reload",
      args: Record<string, unknown> = {},
    ) =>
      Effect.gen(function* () {
        const tab = yield* resolveTab(tabId, action);
        if (!tab?.id) return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
        if (isRestrictedUrl(tab.url)) return { ok: false, error: "Restricted URL" };
        const { navigated } = yield* withNavigationWatch(
          tab.id,
          Effect.tryPromise({
            try: () =>
              action === "back"
                ? chrome.tabs.goBack(tab.id!)
                : action === "forward"
                  ? chrome.tabs.goForward(tab.id!)
                  : chrome.tabs.reload(tab.id!, { bypassCache: Boolean(args.bypassCache) }),
            catch: (error) => {
              const raw = error instanceof Error ? error.message : String(error);
              if (action === "back" && /next page in history/i.test(raw)) {
                return new Error("Cannot go back: no previous page in tab history.");
              }
              return error instanceof Error ? error : new Error(raw);
            },
          }),
        );
        if (navigated || action === "reload") clearSnapshotHandle(tab.id);
        const updatedTab = yield* Effect.tryPromise({
          try: () => chrome.tabs.get(tab.id!),
          catch: () => null,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        const url = yield* settledUrl(tab.id, updatedTab?.url ?? tab.url ?? "");
        const title = url.startsWith("restricted://") ? "" : (updatedTab?.title ?? tab.title ?? "");
        return {
          ok: true,
          tab: { id: tab.id, url, title },
          ...(navigated ? { navigated: true } : {}),
        };
      });

    const findElements = (tabId: number | null, args: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const selector = typeof args.selector === "string" ? args.selector.trim() : "";
        const text = String(args.text ?? "")
          .trim()
          .toLowerCase();
        const role = String(args.role ?? "")
          .trim()
          .toLowerCase();
        const exact = args.exact === true;
        const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 20)));
        const includeHidden = args.includeHidden === true;
        if (selector) {
          const tab = yield* resolveTab(tabId, "find");
          if (!tab?.id) return { ok: false, error: "No tab", code: TOOL_CODES.noTab };
          const dialogBlocked = openDialogFailure(tab.id);
          if (dialogBlocked) return dialogBlocked;
          if (isRestrictedUrl(tab.url)) return { ok: false, error: "Restricted URL" };
          const findAccess = yield* getAccessState;
          const allowedHosts = effectiveAllowedHosts(findAccess.settings);
          const restrictFrames = allowedHosts.length > 0;
          const blocked = blockedOriginDescriptors(findAccess.settings);
          const frames = yield* Effect.tryPromise({
            try: () =>
              chrome.scripting.executeScript({
                target: { tabId: tab.id!, allFrames: !restrictFrames },
                args: [
                  { selector, text, role, exact, limit, includeHidden, blocked, allowedHosts },
                ],
                func: (opts: {
                  selector: string;
                  text: string;
                  role: string;
                  exact: boolean;
                  limit: number;
                  includeHidden: boolean;
                  blocked: readonly BlockedOriginDescriptor[];
                  allowedHosts: readonly string[];
                }) => {
                  try {
                    const parsed = new URL(location.href);
                    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
                    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
                    if (
                      host === "chromewebstore.google.com" ||
                      (host === "chrome.google.com" && parsed.pathname.startsWith("/webstore"))
                    ) {
                      return null;
                    }
                    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
                    const loopback =
                      host === "localhost" ||
                      host.endsWith(".localhost") ||
                      host === "0.0.0.0" ||
                      host === "::1" ||
                      host === "[::1]" ||
                      host === "::ffff:127.0.0.1" ||
                      host === "[::ffff:127.0.0.1]" ||
                      host === "::ffff:7f00:1" ||
                      host === "[::ffff:7f00:1]" ||
                      /^127(?:\.\d{1,3}){3}$/.test(host);
                    for (const item of opts.blocked) {
                      if (parsed.protocol !== item.protocol || port !== item.port) continue;
                      if (host === item.host || (loopback && item.loopback)) return null;
                    }
                    if (
                      opts.allowedHosts.length > 0 &&
                      !opts.allowedHosts.some(
                        (allowed) => host === allowed || host.endsWith(`.${allowed}`),
                      )
                    ) {
                      return null;
                    }
                    let queried: NodeListOf<Element>;
                    try {
                      queried = document.querySelectorAll(opts.selector);
                    } catch (error) {
                      return {
                        __selectorError:
                          error instanceof Error
                            ? error.message
                            : `Invalid selector: ${opts.selector}`,
                      };
                    }
                    const escapeId = (value: string): string =>
                      typeof CSS !== "undefined" && typeof CSS.escape === "function"
                        ? CSS.escape(value)
                        : value.replace(/([^\w-])/g, "\\$1");
                    const selectorFor = (el: Element): string => {
                      if (el === document.body) return "body";
                      if (el.id) return `#${escapeId(el.id)}`;
                      if (!el.parentElement) return opts.selector;
                      const path: string[] = [];
                      let current: Element | null = el;
                      while (current && current !== document.body) {
                        const tagName = current.tagName.toLowerCase();
                        const siblings = current.parentElement
                          ? [...current.parentElement.children].filter(
                              (candidate) => candidate.tagName === current!.tagName,
                            )
                          : [];
                        const suffix =
                          siblings.length > 1
                            ? `:nth-of-type(${siblings.indexOf(current) + 1})`
                            : "";
                        path.unshift(`${tagName}${suffix}`);
                        current = current.parentElement;
                      }
                      return path.length > 0 ? `body > ${path.join(" > ")}` : opts.selector;
                    };
                    const isVisible = (el: Element, rect: DOMRect): boolean => {
                      if (!(rect.width > 0 && rect.height > 0)) return false;
                      if (typeof getComputedStyle === "function") {
                        try {
                          const style = getComputedStyle(el);
                          if (
                            style.display === "none" ||
                            style.visibility === "hidden" ||
                            style.visibility === "collapse" ||
                            style.opacity === "0"
                          ) {
                            return false;
                          }
                        } catch {
                          /* ignore non-DOM mock style errors */
                        }
                      }
                      return true;
                    };
                    const implicitRoleFor = (el: Element, tag: string): string => {
                      if (tag === "a") return "link";
                      if (tag === "button") return "button";
                      if (tag === "textarea") return "textbox";
                      if (tag === "select") return "combobox";
                      if (tag === "img") return "img";
                      if (tag === "nav") return "navigation";
                      if (tag === "main") return "main";
                      if (/^h[1-6]$/.test(tag)) return "heading";
                      if (tag === "input") {
                        const inputType = (el.getAttribute("type") || "text").toLowerCase();
                        if (inputType === "checkbox") return "checkbox";
                        if (inputType === "radio") return "radio";
                        if (inputType === "search") return "searchbox";
                        if (["button", "submit", "reset"].includes(inputType)) return "button";
                        return "textbox";
                      }
                      return tag;
                    };
                    const matched: Array<Record<string, unknown>> = [];
                    for (const el of Array.from(queried)) {
                      if (matched.length >= opts.limit) break;
                      const htmlEl = el as HTMLElement;
                      const tag = el.tagName.toLowerCase();
                      const rawRole = el.getAttribute("role") || "";
                      const elRole = rawRole.toLowerCase();
                      const implied = implicitRoleFor(el, tag);
                      if (
                        opts.role &&
                        elRole !== opts.role &&
                        implied !== opts.role &&
                        tag !== opts.role
                      )
                        continue;
                      const label = (
                        el.getAttribute("aria-label") ||
                        el.getAttribute("placeholder") ||
                        ""
                      ).trim();
                      const innerText = (htmlEl.innerText || "").trim();
                      const display = (label || innerText).slice(0, 100);
                      if (opts.text) {
                        const lText = innerText.toLowerCase();
                        const lLabel = label.toLowerCase();
                        const hit = opts.exact
                          ? lText === opts.text || lLabel === opts.text
                          : `${lLabel} ${lText}`.includes(opts.text);
                        if (!hit) continue;
                      }
                      const rect = el.getBoundingClientRect();
                      if (!opts.includeHidden && !isVisible(el, rect)) continue;
                      const href = tag === "a" ? el.getAttribute("href") || undefined : undefined;
                      matched.push({
                        tag,
                        role: rawRole || undefined,
                        name: display || undefined,
                        text: innerText.slice(0, 100),
                        ...(href ? { href } : {}),
                        selector: selectorFor(el),
                        x: Math.round(rect.x + rect.width / 2),
                        y: Math.round(rect.y + rect.height / 2),
                      });
                    }
                    return matched;
                  } catch {
                    return null;
                  }
                },
              }),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          });
          for (const frame of frames) {
            const raw = frame.result as { __selectorError?: unknown } | null | undefined;
            if (raw && typeof raw === "object" && typeof raw.__selectorError === "string") {
              return { ok: false, error: raw.__selectorError };
            }
          }
          const matches = frames
            .flatMap((frame) => {
              const items = Array.isArray(frame.result)
                ? (frame.result as Array<Record<string, unknown>>)
                : [];
              return items.map((item) => ({ ...item, frameId: frame.frameId }));
            })
            .slice(0, limit);
          return {
            ok: true,
            tab: { id: tab.id, url: tab.url, title: tab.title },
            matches,
          };
        }

        const result = yield* takeSnapshot(
          tabId,
          {
            remember: false,
            maxNodes: limit,
            includeHidden: args.includeHidden === true,
          },
          { text, role, exact },
        );
        if (!result.ok) return result;
        const snapshot = result.snapshot as { nodes?: readonly SnapshotNode[] } | undefined;
        const implicitSnapshotRole = (node: SnapshotNode): string => {
          const tag = String(node.tag || "").toLowerCase();
          if (tag === "a") return "link";
          if (tag === "button") return "button";
          if (tag === "textarea") return "textbox";
          if (tag === "select") return "combobox";
          if (tag === "img") return "img";
          if (tag === "nav") return "navigation";
          if (tag === "main") return "main";
          if (/^h[1-6]$/.test(tag)) return "heading";
          if (tag === "input") {
            const inputType = String(node.type || "text").toLowerCase();
            if (inputType === "checkbox") return "checkbox";
            if (inputType === "radio") return "radio";
            if (inputType === "search") return "searchbox";
            if (["button", "submit", "reset"].includes(inputType)) return "button";
            return "textbox";
          }
          return tag;
        };
        const scoreNode = (node: SnapshotNode): number => {
          if (!text) return 1;
          const n = String(node.name ?? "")
            .trim()
            .toLowerCase();
          const t = String(node.text ?? "")
            .trim()
            .toLowerCase();
          const h = String(node.href ?? "")
            .trim()
            .toLowerCase();
          const isHrefFallback = Boolean(h && n === h);
          if (exact) {
            if ((!isHrefFallback && n === text) || t === text) return 3;
            return 0;
          }
          if ((!isHrefFallback && n === text) || t === text) return 4;
          if ((!isHrefFallback && n.startsWith(text)) || t.startsWith(text)) return 3;
          if ((!isHrefFallback && n.includes(text)) || t.includes(text)) return 2;
          if (h && h.includes(text)) return 1;
          return 0;
        };
        const matches = (snapshot?.nodes ?? [])
          .filter((node) => {
            if (role) {
              const explicit = String(node.role || "").toLowerCase();
              const tag = String(node.tag || "").toLowerCase();
              const implied = implicitSnapshotRole(node);
              if (explicit !== role && implied !== role && tag !== role) return false;
            }
            return scoreNode(node) > 0;
          })
          .sort((a, b) => scoreNode(b) - scoreNode(a))
          .slice(0, limit)
          .map(({ i: _i, index: _index, ...rest }) => ({
            ...rest,
            text: rest.text ?? rest.name ?? "",
          }));
        return { ok: true, tab: result.tab, matches };
      });

    const waitFor = (tabId: number | null, args: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const hasElement = Boolean(args.selector || args.text || args.role);
        if (!args.url && !hasElement) {
          return {
            ok: false,
            error: "wait requires at least one condition (url, selector, text, or role)",
          };
        }
        const startedAt = yield* Clock.currentTimeMillis;
        const timeoutMs = Math.min(120_000, Math.max(100, Number(args.timeoutMs) || 10_000));
        const waitState = String(args.state ?? "");
        if (waitState && !["visible", "hidden", "gone"].includes(waitState)) {
          return {
            ok: false,
            error: `Invalid wait state "${waitState}". Expected "visible", "hidden", or "gone".`,
          };
        }
        while ((yield* Clock.currentTimeMillis) - startedAt < timeoutMs) {
          const tab = yield* resolveTab(tabId, "wait");
          if (!tab?.id) return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
          const dialogBlocked = openDialogFailure(tab.id);
          if (dialogBlocked) return dialogBlocked;
          const urlMatched = !args.url || String(tab.url ?? "").includes(String(args.url));
          const wantAbsent = waitState === "hidden" || waitState === "gone";
          if (!hasElement && urlMatched !== wantAbsent) {
            return {
              ok: true,
              matched: true,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedAt,
            };
          }
          if (!hasElement || !urlMatched) {
            yield* delay(200);
            continue;
          }
          const found = yield* findElements(tab.id, {
            ...args,
            includeHidden: waitState === "gone",
          }).pipe(
            Effect.catch((error) => {
              const msg = error instanceof Error ? error.message : String(error);
              if (
                /Frame with ID .* was removed|frame was removed|Receiving end does not exist|Execution context was destroyed|Cannot access contents of the page/i.test(
                  msg,
                )
              ) {
                return Effect.succeed({ ok: true as const, matches: [], __transient: true });
              }
              return Effect.fail(error);
            }),
          );
          if (!found.ok) return found;
          if ((found as { __transient?: boolean }).__transient) {
            yield* delay(200);
            continue;
          }
          const matches = Array.isArray((found as { matches?: unknown }).matches)
            ? (found as { matches: unknown[] }).matches
            : [];
          const present = matches.length > 0;
          if (present !== wantAbsent) {
            return {
              ok: true,
              matched: true,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedAt,
            };
          }
          yield* delay(200);
        }
        return {
          ok: false,
          error: `Wait timed out after ${timeoutMs}ms`,
          code: TOOL_CODES.timeout,
        };
      });

    const runAdvanced = (tool: string, tabId: number | null, args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const tab = yield* resolveTab(tabId, tool);
        if (!tab?.id) return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
        const groupId = yield* getOwnedGroupId;
        const access = yield* assertToolAccess({ tool, tab, groupId, advanced: true });
        let tabOrigin = "";
        try {
          if (tab.url) tabOrigin = new URL(tab.url).origin;
        } catch {
          tabOrigin = "";
        }
        const scope = {
          origin: tabOrigin,
          sessionId: access.session?.id ?? null,
          credentialGeneration: access.settings.credentialGeneration,
          expiresAt:
            access.settings.cdpMode === "session" ||
            (access.settings.accessMode === "full" && access.settings.fullAccess === "session")
              ? (access.session?.expiresAt ?? null)
              : null,
        };
        if (tool === "screenshot" || tool === "pdf") {
          const privacyBlock = yield* screenshotBlock(tab, tool);
          if (privacyBlock) return privacyBlock;
        }
        const result = yield* cdpTools.runCdpTool(tool, tab.id, args, scope);
        const evalNavigated =
          tool === "evaluate" && result.ok === false && result.navigated === true;
        if (
          evalNavigated ||
          ((tool === "screenshot" || tool === "evaluate" || tool === "pdf") && result.ok)
        ) {
          if (tool === "evaluate" && result.ok) {
            yield* delay(40);
          }
          const after = yield* Effect.tryPromise({
            try: () => chrome.tabs.get(tab.id!),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          const afterGroupId = yield* getOwnedGroupId;
          const stillAllowed = after
            ? yield* assertToolAccess({
                tool,
                tab: after,
                groupId: afterGroupId,
                advanced: true,
              }).pipe(
                Effect.as(true),
                Effect.catch(() => Effect.succeed(false)),
              )
            : false;
          const actionLabel =
            tool === "screenshot"
              ? "screenshot capture"
              : tool === "pdf"
                ? "PDF capture"
                : "evaluation";
          if (!after || !stillAllowed) {
            return {
              ok: false,
              error: `Tab changed or left access scope during ${actionLabel}`,
              code: ACCESS_CODES.outsideGroup,
            };
          }
          const stripHash = (u: string | undefined): string => (u ?? "").split("#")[0] ?? "";
          const sameDocHashOnly =
            tool === "evaluate" &&
            !evalNavigated &&
            Boolean(tab.url && after.url) &&
            stripHash(tab.url) === stripHash(after.url) &&
            !after.pendingUrl &&
            after.status !== "loading";
          const urlChanged =
            evalNavigated ||
            (!sameDocHashOnly && Boolean(tab.url && after.url && after.url !== tab.url)) ||
            Boolean(after.pendingUrl && stripHash(after.pendingUrl) !== stripHash(tab.url)) ||
            (tool === "evaluate" && after.status === "loading" && tab.status !== "loading");
          if (urlChanged) {
            if (tool === "evaluate") {
              clearSnapshotHandle(tab.id);
              return {
                ok: true,
                navigated: true,
                url: after.pendingUrl || after.url,
                note: "Evaluation triggered a navigation; return value withheld.",
              };
            }
            return {
              ok: false,
              error: `Tab navigated during ${actionLabel}`,
              code: TOOL_CODES.failed,
            };
          }
          return tool === "screenshot"
            ? { ...result, tab: { id: after.id, url: after.url, title: after.title } }
            : result;
        }
        return result;
      });

    const dispatchBrowserTool = (requestedTool: string, requestedArgs: Record<string, unknown>) =>
      Effect.gen(function* () {
        const requested = String(requestedTool || "").replace(TOOL_PREFIX_RE, "");
        const call =
          requested === "act"
            ? actionToolCall(requestedArgs)
            : { ok: true as const, value: { tool: requested, args: requestedArgs } };
        if (!call.ok) return call;
        const name = call.value.tool;
        const target = withResolvedRef(call.value.args);
        if (!target.ok) return target;
        const args = target.value;
        const rawTabId = args.tabId ?? args.tab_id ?? null;
        const tabId = rawTabId != null ? Number(rawTabId) : null;

        if (name === "session.status" || name === "session_status") {
          const { agentsPaused } = yield* settingsStore.getSettings();
          return { ok: true, ...(yield* accessAdvertisement), paused: agentsPaused };
        }
        if (name === "session.stop" || name === "session_stop") {
          yield* endControlSession;
          yield* cdpTools.detachAll();
          return { ok: true, stopped: true };
        }

        if (name === "session.sync.status") {
          const { sessionSync } = yield* settingsStore.getSettings();
          return {
            ok: true,
            enabled: sessionSync.enabled,
            workspaceId: sessionSync.workspaceId,
            lastSync: receiptOf(yield* readSyncReceipts, sessionSync.workspaceId),
          };
        }

        const access = yield* getAccessState;
        if (access.settings.accessMode === "full" && !reachesAllTabs(access) && name !== "ping") {
          return {
            ok: false,
            error:
              "Full access is paused. Ask the user to allow it in the Tank Browser side panel.",
            code: ACCESS_CODES.sessionRequired,
          };
        }

        switch (name) {
          case "tabs.list":
          case "list_tabs":
          case "listTabs":
            return { ok: true, tabs: yield* listControllableTabs };

          case "tabs.open":
          case "open_tab":
          case "openTab":
            return yield* navigate(null, {
              url: args.url,
              newTab: true,
              active: args.active !== false,
            });

          case "navigate":
          case "open":
            return yield* navigate(tabId, args);

          case "tabs.activate": {
            const tab = yield* resolveTab(tabId, "tabs.activate");
            if (!tab?.id)
              return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
            const updated = yield* Effect.tryPromise({
              try: () => chrome.tabs.update(tab.id!, { active: true }),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
            const rawUrl = updated?.url ?? tab.url ?? "";
            const safeUrl = isRestrictedUrl(rawUrl)
              ? `restricted://${accessHostLabel(rawUrl)}`
              : yield* settledUrl(tab.id, rawUrl);
            const safeTitle = safeUrl.startsWith("restricted://") ? "" : (updated?.title ?? "");
            return {
              ok: true,
              tab: { id: updated?.id ?? tab.id, url: safeUrl, title: safeTitle },
            };
          }

          case "tabs.close": {
            if (tabId == null || !Number.isFinite(tabId)) {
              return { ok: false, error: "tabs.close requires an explicit tabId" };
            }
            const tab = yield* resolveTab(tabId, "tabs.close");
            if (!tab?.id)
              return { ok: false, error: "No controllable tab", code: TOOL_CODES.noTab };
            yield* Effect.tryPromise({
              try: () => chrome.tabs.remove(tab.id!),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
            clearSnapshotHandle(tab.id);
            yield* cdpTools.detachTab(tab.id);
            return { ok: true, tabId: tab.id };
          }

          case "back":
          case "forward":
          case "reload":
            return yield* historyAction(tabId, name, args);

          case "snapshot":
          case "take_snapshot":
          case "takeSnapshot":
            return yield* snapshotWithScreenshot(tabId, args);

          case "find":
            return yield* findElements(tabId, args);

          case "wait":
            return yield* waitFor(tabId, args);

          case "click":
            return yield* domAction(tabId, "click", args);

          case "dblclick":
          case "hover":
          case "focus":
          case "press":
          case "select":
          case "check":
          case "scroll":
          case "upload":
            return yield* domAction(tabId, name, args);

          case "clickAt":
          case "drag":
          case "hotkey":
            return yield* visualAction(tabId, name, args);

          case "type":
          case "fill":
            return yield* typeText(tabId, args);

          case "screenshot":
          case "capture":
            return args.fullPage
              ? yield* runAdvanced("screenshot", tabId, args)
              : yield* screenshot(tabId, args);

          case "downloads.list": {
            const fullAccess = reachesAllTabs(access);
            const hasHostFilter =
              access.settings.accessMode === "limited" && access.settings.allowedHosts.length > 0;
            if (!fullAccess && !hasHostFilter) {
              return {
                ok: false,
                error:
                  "Download history spans the whole browser profile. Open All tabs access or set an allowed-sites scope first.",
                code: ACCESS_CODES.outsideGroup,
              };
            }
            const requestedLimit = Math.min(100, Math.max(1, Number(args.limit) || 20));
            const items = yield* Effect.tryPromise({
              try: () =>
                chrome.downloads.search({
                  limit: fullAccess ? requestedLimit : 100,
                  ...(typeof args.state === "string" && args.state
                    ? { state: args.state as chrome.downloads.State }
                    : {}),
                  orderBy: ["-startTime"],
                }),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
            const filtered = fullAccess
              ? items
              : items
                  .filter(
                    (item) =>
                      hostAllowed(item.url, access.settings.allowedHosts) &&
                      (!item.finalUrl || hostAllowed(item.finalUrl, access.settings.allowedHosts)),
                  )
                  .slice(0, requestedLimit);
            return {
              ok: true,
              downloads: filtered.map((item) => ({
                id: String(item.id),
                url: redactUrl(item.url || ""),
                filename: (item.filename || "").split(/[\\/]/).pop() || "",
                state: item.state,
                danger: item.danger,
                startedAt: Date.parse(item.startTime) || 0,
                ...(item.endTime ? { completedAt: Date.parse(item.endTime) || 0 } : {}),
                bytes: item.bytesReceived,
                totalBytes: item.totalBytes,
              })),
            };
          }

          case "dialog.handle":
          case "console.list":
          case "network.list":
          case "evaluate":
          case "pdf":
          case "viewport.set":
            return yield* runAdvanced(name, tabId, args);

          case "ping":
            return {
              ok: true,
              mode: "extension-reverse",
              ts: yield* Clock.currentTimeMillis,
              protocolVersion: 2,
            };

          default:
            return {
              ok: false,
              error: `Unknown tool: ${name}`,
              code: TOOL_CODES.unsupported,
              supported: BROWSER_TOOL_NAMES,
            };
        }
      });

    const runBrowserTool = (
      tool: string,
      args: Record<string, unknown> = {},
    ): Effect.Effect<Record<string, unknown>> =>
      dispatchBrowserTool(tool, args).pipe(
        Effect.provide(storageLayer),
        Effect.map((raw): Record<string, unknown> => {
          const result = raw as Record<string, unknown>;
          return result.ok === false && !result.code
            ? { ...result, code: TOOL_CODES.failed }
            : result;
        }),
        Effect.catch((error): Effect.Effect<Record<string, unknown>> => {
          if (error instanceof BrowserAccessError) {
            return Effect.succeed({ ok: false, error: error.message, code: error.code });
          }
          const message =
            error && typeof error === "object" && "message" in error
              ? String((error as { message: unknown }).message)
              : String(error);
          return Effect.succeed({ ok: false, error: message, code: TOOL_CODES.failed });
        }),
      );

    const checkTabScope = (tab: chrome.tabs.Tab): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const groupId = yield* getOwnedGroupId;
        return yield* assertToolAccess({ tool: "evaluate", tab, groupId, advanced: true }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      }).pipe(Effect.provide(storageLayer));

    return {
      listAgentTabs,
      ensureAgentTabGroup,
      detachAll: () => cdpTools.detachAll(),
      detachTab: (tabId) => cdpTools.detachTab(tabId),
      clearSnapshots: () => Effect.sync(() => snapshotHandles.clear()),
      hasAttachedTab: (tabId) => cdpTools.hasAttachedTab(tabId),
      checkTabScope,
      runBrowserTool,
    };
  }),
);
