import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { readDeskOrigins } from "../scripts/desk-origins.ts";
import {
  returnAddress,
  signInReturns,
  startedSignIn,
} from "../src/implementation/sign-in-return.ts";

const DESK = "https://desk.example";
const BETA = "https://beta.desk.example";
const DESKS = [DESK, BETA];
const HERE = "http://127.0.0.1:47615";
const STATE = `desk.${"a".repeat(43)}`;
const OTHER = `desk.${"b".repeat(43)}`;
const CODE = "4/0made-up_code.0123456789";

const google = (change: Record<string, string> = {}, page = "/o/oauth2/v2/auth") =>
  `https://accounts.google.com${page}?${new URLSearchParams({
    client_id: "1-made-up.apps.googleusercontent.com",
    redirect_uri: HERE,
    response_type: "code",
    state: STATE,
    ...change,
  })}`;
const start = (to = google(), desk = DESK) => `${desk}/oauth/start#${new URLSearchParams({ to })}`;
const back = (answer: Record<string, string> = {}) =>
  `${HERE}/?${new URLSearchParams({ state: STATE, code: CODE, ...answer })}`;
const taken = `${DESK}/oauth/return#${new URLSearchParams({ state: STATE, code: CODE })}`;
const signIn = { desk: DESK, state: STATE };

describe("the address that starts a sign-in", () => {
  test("is the start page of a known Desk, on its way to Google and back to this computer", () => {
    expect(startedSignIn(start(), DESKS)).toEqual(signIn);
    expect(startedSignIn(start(google(), BETA), DESKS)).toEqual({ desk: BETA, state: STATE });
  });

  test.each([
    ["another website", start(google(), "https://other.example")],
    ["a look-alike", start(google(), "https://desk.example.other.example")],
    ["a Desk without HTTPS", start(google(), "http://desk.example")],
    ["another port of Desk", start(google(), "https://desk.example:8443")],
    ["another page of Desk", start().replace("/oauth/start", "/oauth/other")],
    ["another page than Google's", start(google().replace("accounts.google", "accounts.example"))],
    ["another page at Google", start(google({}, "/o/oauth2/other"))],
    ["a way back through the web", start(google({ redirect_uri: "https://id.example/oauth" }))],
    ["a way back to another port", start(google({ redirect_uri: "http://127.0.0.1:47616" }))],
    ["a state that is not Desk's", start(google({ state: "abc" }))],
    ["two states", start(`${google()}&state=${OTHER}`)],
    ["two addresses", `${start()}&to=${encodeURIComponent(google())}`],
    ["Google itself", google()],
    ["no address", "not an address"],
  ])("is not %s", (_, address) => {
    expect(startedSignIn(address, DESKS)).toBeNull();
  });
});

describe("the address that Google ends on", () => {
  test("gives Desk the state and the code, and nothing else of it", () => {
    expect(returnAddress(back({ scope: "email", authuser: "0" }), signIn)).toBe(taken);
  });

  test("gives Desk a refusal too", () => {
    const refused = `${HERE}/?state=${STATE}&error=access_denied`;
    expect(returnAddress(refused, signIn)).toBe(
      `${DESK}/oauth/return#state=${STATE}&error=access_denied`,
    );
  });

  test.each([
    ["another sign-in", back({ state: OTHER })],
    ["another port", back().replace("47615", "47616")],
    ["the port's default", back().replace(":47615", "")],
    ["another name of this computer", back().replace("127.0.0.1", "localhost")],
    ["another path", back().replace("/?", "/else?")],
    ["HTTPS", back().replace("http:", "https:")],
    ["no answer", `${HERE}/?state=${STATE}`],
    ["two codes", `${back()}&code=${CODE}`],
    ["two states", `${back()}&state=${STATE}`],
    ["a code in another form", back({ code: "a b<c>&d=1" })],
    ["an error in another form", `${HERE}/?state=${STATE}&error=%3Cb%3E`],
  ])("is not %s", (_, address) => {
    expect(returnAddress(address, signIn)).toBeNull();
  });
});

describe("the tab of a sign-in", () => {
  let stored: Record<string, unknown>;
  let time: number;
  let gone: Array<readonly [number, string]>;
  const storage = {
    get: vi.fn(async () => structuredClone(stored)),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(stored, structuredClone(items));
    }),
  };
  /** A worker that Chrome just started. */
  const worker = (desks = DESKS) =>
    signInReturns({
      desks,
      storage: storage as never,
      go: async (tabId, address) => gone.push([tabId, address]),
      now: () => time,
    });
  beforeEach(() => {
    stored = {};
    time = 1_000;
    gone = [];
    vi.clearAllMocks();
  });

  test("goes back to Desk, also when Chrome ended the worker meanwhile", async () => {
    await worker()(7, start());
    await worker()(7, back());
    expect(gone).toEqual([[7, taken]]);
  });

  test("goes back once", async () => {
    const see = worker();
    await see(7, start());
    await Promise.all([see(7, back()), see(7, back())]);
    await see(7, back());
    expect(gone).toHaveLength(1);
  });

  test("stays where it is without a sign-in that waits in this very tab", async () => {
    const see = worker();
    await see(7, back());
    await see(8, start());
    await see(7, back());
    expect(gone).toEqual([]);
  });

  test("stays where it is when the sign-in is too old", async () => {
    const see = worker();
    await see(7, start());
    time += 10 * 60_000;
    await see(7, back());
    expect(gone).toEqual([]);
  });

  test("goes back with the newest sign-in only", async () => {
    const see = worker();
    await see(7, start(google({ state: OTHER })));
    await see(7, start());
    await see(7, back({ state: OTHER }));
    expect(gone).toEqual([]);
    await see(7, back());
    expect(gone).toEqual([[7, taken]]);
  });

  test("stays where it is when Chrome can't save that the answer is used", async () => {
    const see = worker();
    await see(7, start());
    storage.set.mockRejectedValueOnce(new Error("QUOTA_BYTES"));
    await see(7, back());
    expect(gone).toEqual([]);
  });

  test("does nothing at all in a build that names no Desk", async () => {
    const see = worker([]);
    await see(7, start());
    await see(7, back());
    expect(storage.get).not.toHaveBeenCalled();
    expect(gone).toEqual([]);
  });

  test("leaves no code in the storage, and reads nothing for other addresses", async () => {
    const see = worker();
    await see(7, "https://example.test/?state=x&code=y");
    await see(7, undefined);
    expect(storage.get).not.toHaveBeenCalled();
    await see(7, start());
    await see(7, back());
    expect(JSON.stringify(storage.set.mock.calls)).not.toContain(CODE);
    expect(stored).toEqual({ signInReturns: {} });
  });
});

describe("DESK_ORIGINS, the build setting", () => {
  test("is off without a value, and takes exact HTTPS origins", () => {
    expect(readDeskOrigins(undefined)).toEqual([]);
    expect(readDeskOrigins(" ")).toEqual([]);
    expect(readDeskOrigins(`${DESK}, ${BETA}`)).toEqual([DESK, BETA]);
  });

  test.each([
    "http://desk.example",
    "https://*.desk.example",
    "https://*",
    "https://desk.example/",
    "https://desk.example/path",
    "https://desk.example?x=1",
    "https://user@desk.example",
    "https://DESK.example",
    "desk.example",
    "<all_urls>",
    `${DESK},`,
    `${DESK},${DESK}`,
  ])("stops the build at %s", (value) => {
    expect(() => readDeskOrigins(value)).toThrow("DESK_ORIGINS");
  });

  describe("in a real build", () => {
    let folder = "";
    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), "extension-build-"));
      return () => rm(folder, { recursive: true });
    });
    /** The worker that `scripts/build.ts` makes. It starts in `folder`, where Bun looks for `.env`. */
    async function worker(args: readonly string[], setting: Record<string, string>) {
      const script = fileURLToPath(new URL("../scripts/build.ts", import.meta.url));
      const { PATH = "", HOME = "" } = process.env;
      const out = join(folder, "out");
      const { status, stderr } = spawnSync("bun", [script, `--out=${out}`, ...args], {
        cwd: folder,
        env: { PATH, HOME, ...setting },
        encoding: "utf8",
      });
      expect(status, stderr).toBe(0);
      return readFile(join(out, "background.js"), "utf8");
    }

    test.each([
      ["the environment", { DESK_ORIGINS: DESK }, ""],
      ["a .env file", {}, `DESK_ORIGINS=${DESK}\n`],
    ])(
      "from %s is in a build of your own, and not in the release",
      async (_, setting, file) => {
        await writeFile(join(folder, ".env"), file);
        expect(await worker([], setting)).toContain(DESK);
        expect(await worker(["--release"], setting)).not.toContain(DESK);
      },
      60_000,
    );
  });

  test("the archive holds the release build", async () => {
    const source = await readFile(new URL("../scripts/package.ts", import.meta.url), "utf8");
    // The last step before the archive.
    expect(source).toMatch(/\["scripts\/build\.ts", "--release"\],?\s*\];/);
  });
});
