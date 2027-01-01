/**
 * The way back of a Google sign-in that Desk started with a client of the kind "Desktop app". Google
 * sends such a sign-in to an address on this computer where nothing listens. Without this the user
 * copies that address by hand.
 *
 * Web pages can't talk to the extension, and that stays so. Desk leads the tab of the sign-in over its
 * own page `/oauth/start`, which goes on to Google. The extension sees the address, as it does for every
 * tab, and remembers the tab and the sign-in's `state`. When the same tab comes to the one address on
 * this computer with the same `state`, it goes to Desk's own return page, once.
 *
 * Only the Desks that the build names (`DESK_ORIGINS`, `scripts/desk-origins.ts`), and none by default:
 * with any site allowed, a website could collect the codes that are meant for a program on this
 * computer. Desk itself takes only the `state` that it waits for.
 */

const START_PATH = "/oauth/start";
const RETURN_PATH = "/oauth/return";
const GOOGLE = "https://accounts.google.com/o/oauth2/v2/auth";
/** Google's `redirect_uri`, and the origin of the page that it ends on. */
const HERE = "http://127.0.0.1:47615";
const STATE = /^[a-z]+\.[A-Za-z0-9_-]{43}$/;
const CODE = /^[A-Za-z0-9._~/-]{8,1024}$/;
const ERROR = /^[a-z_]{1,64}$/;
/** As long as a sign-in waits in Desk. */
const WAIT_MS = 10 * 60_000;
const WAITING_KEY = "signInReturns";

export interface StartedSignIn {
  readonly desk: string;
  readonly state: string;
}

function parsed(address: string): URL | null {
  try {
    const url = new URL(address);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

/** The value of a parameter that is there exactly once. */
const one = (params: URLSearchParams, name: string): string | null => {
  const all = params.getAll(name);
  return all.length === 1 ? (all[0] ?? null) : null;
};

/** The sign-in that this address of a Desk starts, or null for any other address. */
export function startedSignIn(address: string, desks: readonly string[]): StartedSignIn | null {
  const url = parsed(address);
  if (!url || !desks.includes(url.origin) || url.pathname !== START_PATH || url.search) return null;
  const google = parsed(one(new URLSearchParams(url.hash.slice(1)), "to") ?? "");
  if (!google || google.origin + google.pathname !== GOOGLE) return null;
  if (one(google.searchParams, "redirect_uri") !== HERE) return null;
  const state = one(google.searchParams, "state");
  return state && STATE.test(state) ? { desk: url.origin, state } : null;
}

/** Where the tab goes with Google's answer to this sign-in, or null when the address holds none. */
export function returnAddress(address: string, signIn: StartedSignIn): string | null {
  const url = parsed(address);
  if (!url || url.origin !== HERE || url.pathname !== "/") return null;
  if (one(url.searchParams, "state") !== signIn.state) return null;
  const answer = new URLSearchParams({ state: signIn.state });
  const error = one(url.searchParams, "error");
  const code = one(url.searchParams, "code");
  if (url.searchParams.has("error")) {
    if (!error || !ERROR.test(error)) return null;
    answer.set("error", error);
  } else {
    if (!code || !CODE.test(code)) return null;
    answer.set("code", code);
  }
  return `${signIn.desk}${RETURN_PATH}#${answer}`;
}

interface Waiting extends StartedSignIn {
  readonly until: number;
}
type WaitingTabs = Readonly<Record<string, Waiting>>;

/** The Desks, and the parts of Chrome that this needs. */
export interface SignInReturnOptions {
  readonly desks: readonly string[];
  readonly storage: Pick<chrome.storage.StorageArea, "get" | "set">;
  readonly go: (tabId: number, address: string) => Promise<unknown>;
  readonly now: () => number;
}

/**
 * Takes each new address of a tab. What waits is in `chrome.storage.session`, because Chrome may end the
 * worker while the user is at Google: the tab, the Desk, the `state` and the time. Never the answer.
 */
export function signInReturns({ desks, storage, go, now }: SignInReturnOptions) {
  /** One after the other, so that an answer is used once. */
  let last: Promise<void> = Promise.resolve();

  async function look(tabId: number, address: string): Promise<void> {
    const stored = (await storage.get(WAITING_KEY))[WAITING_KEY] as WaitingTabs | undefined;
    const waiting = Object.fromEntries(
      Object.entries(stored ?? {}).filter(([, { until }]) => until > now()),
    );
    const started = startedSignIn(address, desks);
    if (started) {
      waiting[tabId] = { ...started, until: now() + WAIT_MS };
      await storage.set({ [WAITING_KEY]: waiting });
      return;
    }
    const mine = waiting[tabId];
    const back = mine && returnAddress(address, mine);
    if (!back) return;
    delete waiting[tabId];
    // First: when it can't be saved that this one is used, the user copies the address by hand.
    await storage.set({ [WAITING_KEY]: waiting });
    await go(tabId, back);
  }

  return (tabId: number, address: string | undefined): Promise<void> => {
    const ours =
      address !== undefined &&
      desks.length > 0 &&
      (address.startsWith(`${HERE}/`) ||
        desks.some((desk) => address.startsWith(`${desk}${START_PATH}#`)));
    // Chrome's own words could quote the address, which holds a one-time code.
    if (ours) last = last.then(() => look(tabId, address)).catch(() => {});
    return last;
  };
}
