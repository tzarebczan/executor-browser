import { describe, expect, test } from "vitest";
import {
  attributionFrom,
  browserActivityEntry,
  buildActiveUse,
  displayActor,
  modernizeActivity,
} from "../src/implementation/activity.ts";

describe("activity", () => {
  test("rewrites the transport's old name out of history already written", () => {
    const { entries, changed } = modernizeActivity([
      { id: "a", message: "Reverse bridge session bbs_msfp4k2" },
      { id: "b", message: "Reverse channel unavailable: server endpoint missing" },
      { id: "c", message: "Reverse session open failed; retrying on keepalive" },
      { id: "d", summary: "Checked browser connection", detail: "Extension reverse bridge" },
    ]);

    expect(changed).toBe(true);
    expect(entries.map((entry) => entry.message ?? entry.detail)).toEqual([
      "Agent control connected",
      "Agent control is not available on this server",
      "Could not open agent control; retrying shortly",
      "Agent control channel",
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/bbs_|reverse|bridge/i);
  });

  test("leaves current entries untouched, and says so by identity", () => {
    const current = [
      { id: "a", t: 1, kind: "bridge", message: "Agent control connected" },
      {
        id: "b",
        t: 2,
        kind: "browser-use",
        message: "x",
        summary: "Listed controlled tabs",
        detail: "1 tab",
      },
    ];
    const result = modernizeActivity(current);

    expect(result.changed).toBe(false);
    expect(result.entries).toBe(current);
  });

  test("keeps the client's claim about itself apart from the authenticated principal", () => {
    const spoofed = attributionFrom({ name: "claude-code", principal: "user_9f2" });
    expect(spoofed.actor).toBe("Claude");
    expect(spoofed.actorClaimed).toBe(true);
    expect(spoofed.principal).toBe("user_9f2");

    const anonymous = attributionFrom({ name: "unknown", principal: "user_9f2" });
    expect(anonymous.actor).toBe("An agent");
    expect(anonymous.principal).toBe("user_9f2");
  });

  test("never reports an agent name as verified, even when one is supplied", () => {
    const entry = browserActivityEntry(
      { id: "job-9", tool: "ping", args: {}, caller: { name: "Executor", principal: "user_1" } },
      { ok: true },
      0,
      5,
    );
    expect(entry.actorClaimed).toBe(true);
    expect(entry.principal).toBe("user_1");
  });

  test("normalizes common MCP client names and formats active use summaries", () => {
    expect(displayActor({ name: "codex-mcp", version: "1" })).toBe("Codex");
    expect(displayActor({ name: "claude-code" })).toBe("Claude");
    expect(displayActor({ name: "grok-agent" })).toBe("Grok");
    expect(displayActor(undefined)).toBe("An agent");

    const active = buildActiveUse({ name: "claude-code" }, "click", {}, 100);
    expect(active.summary).toBe("Claude is clicking…");
  });

  test("keeps the site of a page, never its path or title, also in older entries", () => {
    const secret = "https://mail.example/reset/tok-secret?code=1";
    const entry = browserActivityEntry(
      { id: "job", tool: "navigate", args: { url: secret }, caller: { name: "codex" } },
      { ok: true, tab: { id: 7, title: "Inbox of Ann", url: secret } },
      1,
      2,
    );
    expect(entry.detail).toBe("mail.example");
    expect(JSON.stringify(entry)).not.toMatch(/tok-secret|Inbox/);
    const { entries } = modernizeActivity([
      { id: "a", message: `Opened ${secret}` },
      { id: "b", message: "Added Inbox of Ann to Executor" },
      { id: "c", message: "Added github.com to Tank" },
      { id: "d", message: "x", target: { id: 1, title: "Inbox of Ann", url: secret } },
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/tok-secret|Inbox/);
    expect(entries.map(({ message }) => message)).toEqual([
      "Opened mail.example",
      "Added a tab to Executor",
      "Added github.com to Tank",
      "x",
    ]);
  });

  test("records useful snapshot attribution and target details", () => {
    const entry = browserActivityEntry(
      {
        id: "job-1",
        tool: "snapshot",
        args: { tabId: 7 },
        caller: { name: "codex", version: "2.0" },
      },
      {
        ok: true,
        tab: { id: 7, title: "Example", url: "https://example.test/page" },
        snapshot: { nodes: [{}, {}] },
      },
      100,
      145,
    );

    expect(entry.actor).toBe("Codex");
    expect(entry.summary).toBe("Inspected page structure");
    expect(entry.detail).toBe("2 accessible nodes");
    expect(entry.target).toEqual({ id: 7, title: "", url: "example.test" });
    expect(entry.durationMs).toBe(45);
    expect(entry.outcome).toBe("ok");
  });

  test("does not retain typed text", () => {
    const secret = "do-not-store-this-secret";
    const entry = browserActivityEntry(
      {
        id: "job-2",
        tool: "type",
        args: { tabId: 7, selector: "#query", text: secret, submit: true },
        caller: { name: "claude-code" },
      },
      { ok: true, tabId: 7 },
      200,
      400,
    );

    expect(entry.actor).toBe("Claude");
    expect(entry.summary).toBe("Typed into a page and submitted");
    expect(JSON.stringify(entry)).not.toContain(secret);
  });

  test("does not retain screenshot image data", () => {
    const entry = browserActivityEntry(
      { id: "job-3", tool: "screenshot", args: {}, caller: { name: "grok" } },
      { ok: true, dataUrl: "data:image/jpeg;base64,private-image" },
      300,
      500,
    );

    expect(entry.actor).toBe("Grok");
    expect(JSON.stringify(entry)).not.toContain("private-image");
  });

  const entryOf = (
    tool: string,
    args: Record<string, unknown>,
    result: Record<string, unknown> = { ok: true },
  ) => browserActivityEntry({ id: "job", tool, args }, result, 1, 2);

  test.each([
    [{ key: "Enter" }, "Enter"],
    [{ key: "k", modifiers: ["Control"] }, "Control+k"],
    [{ key: " ", modifiers: ["Control"] }, "Control+Space"],
    [{ key: " " }, "Key not retained"],
    [{ key: " ", modifiers: ["Shift"] }, "Key not retained"],
    [{ key: "h" }, "Key not retained"],
    [{ key: "H", modifiers: ["Shift"] }, "Key not retained"],
    [{ key: "hunter2" }, "Key not retained"],
    [{ key: "7", selector: "#pin" }, "Key not retained"],
  ])("press %j is kept as %j", (args, detail) => {
    expect(entryOf("press", args).detail).toBe(detail);
  });

  test.each([
    [["Space"], "Key not retained"],
    [[" "], "Key not retained"],
    [["\u00a0"], "Key not retained"],
    [["\t"], "Key not retained"],
    [["Shift", "Space"], "Key not retained"],
    [["Shift", " "], "Key not retained"],
    [["Control", "Space"], "Control+Space"],
    [["Control", " "], "Control+Space"],
    [["Alt", " "], "Alt+Space"],
    [["Meta", "Space"], "Meta+Space"],
    [["Control", "Shift", " "], "Control+Shift+Space"],
    [["Control", "\u00a0"], "Control+Space"],
    [["Control", "\t"], "Control+Tab"],
    [["Control", "\n"], "Control+Enter"],
  ])("the keys %j are kept as %j, however they were pressed and read again", (keys, detail) => {
    const pressed = entryOf("press", { key: keys.at(-1), modifiers: keys.slice(0, -1) });
    const combined = entryOf("hotkey", { keys });
    for (const entry of [pressed, combined]) {
      expect(entry.detail).toBe(detail);
      expect(modernizeActivity([entry]).changed).toBe(false);
      // As earlier builds stored it, with their mark and without.
      for (const scrubbed of [{}, { scrubbed: true }]) {
        const { scrubbed: _mark, ...rest } = entry;
        const old = { ...rest, detail: keys.join("+"), ...scrubbed };
        const { entries } = modernizeActivity([old]);
        expect(entries[0]?.detail).toBe(detail);
        expect(modernizeActivity(entries).changed).toBe(false);
      }
    }
  });

  test("keeps no text that an agent looked or waited for", () => {
    for (const tool of ["find", "wait"]) {
      const entry = entryOf(tool, { text: "Your code is 493817" });
      expect(entry.detail).toBe("Text not retained");
      expect(JSON.stringify(entry)).not.toContain("493817");
    }
    const act = entryOf("act", { action: { kind: "waitFor", text: "code 493817" } });
    expect(JSON.stringify(act)).not.toContain("493817");
    expect(entryOf("find", { selector: "#code" }).detail).toBe("Selector #code");
    expect(entryOf("wait", { url: "https://a.test/reset/tok_1" }).detail).toBe("Site a.test");
  });

  test.each([
    ["#pay .total > button", "#pay .total > button"],
    ["INPUT.wide, * + a", "INPUT.wide, * + a"],
    ["#pay .total > button:nth-child(2)", "#pay .total > button…"],
    ['input[value="493817"]', "input…"],
    ["input[value=493817] > b", "input…"],
    ['input[value="4938', "input…"],
    ["[data-x=a\\]493817]", "Element"],
    ["[data-x=/*]*/a493817]", "Element"],
    ["a[data-x=/* /* ]*/ */493817] b", "a…"],
    ["a /* ] 493817 */ > b", "a…"],
    ["a/* 493817", "a…"],
    [":is(input[value=493817", "Element"],
    ["li:is(input[value=493817", "li…"],
    ["li:not(:has(> a:text(/*)*/493817))) b", "li…"],
    ["a:has-text(Pay (now) 493817)", "a…"],
    ["#a\\:493817", "#a…"],
    ["a] 493817", "a…"],
    ["a 493817", "a…"],
    ["text=493817", "Element"],
    ["secret-code-493817", "Element"],
    ["//li[contains(text(),'493817')]/a", "Element"],
  ])("the selector %j is kept as %j", (selector, kept) => {
    expect(entryOf("click", { selector }).detail).toBe(`Selector ${kept}`);
    expect(entryOf("hover", { selector }).detail).toBe(`Selector ${kept}`);
    expect(entryOf("type", { selector, text: "x" }).detail).toBe(`Field ${kept}`);
  });

  test("an error is kept as a fixed sentence, never in the words of a page", () => {
    const thrown = "Error: token tok_1 at https://a.test/reset/tok_2";
    for (const [result, kept] of [
      [{ ok: false, error: thrown }, "The action failed."],
      [{ ok: false, error: thrown, code: "tok_3" }, "The action failed."],
      [{ ok: false, error: thrown, code: "toString" }, "The action failed."],
      [{ ok: false, error: thrown, code: "TIMEOUT" }, "It took too long."],
      [{ ok: false, error: thrown, code: "USER_PAUSED" }, "You took over."],
    ] as const) {
      const entry = entryOf("evaluate", { expression: "f()" }, result);
      expect(entry.error).toBe(kept);
      expect(JSON.stringify(entry)).not.toContain("tok_");
    }
    expect(entryOf("click", {}).error).toBe("");
  });

  test("cleans what earlier versions kept, once", () => {
    const old = (summary: string, detail: string, error = "") => ({
      id: "old",
      t: 1,
      kind: "browser-use",
      message: `Claude: ${summary}`,
      summary,
      detail,
      error,
    });
    const { entries, changed } = modernizeActivity([
      old("Used press on a page", "h"),
      old("Used press on a page", "Enter"),
      old("Used press on a page", "#pin-4938"),
      old("Found page elements", "Your code is 493817"),
      old("Waited for page state", "https://a.test/reset/tok_1"),
      old("Clicked a page element", 'Selector input[value="493817"]'),
      old("Used hover on a page", 'a[href="/reset/tok_1"]'),
      old("Evaluated page JavaScript", "", "Uncaught Error: token tok_1"),
      old("Evaluated page JavaScript", "", 'Unknown key "hunter2"'),
    ]);
    expect(changed).toBe(true);
    expect(entries.map(({ detail, error }) => [detail, error])).toEqual([
      ["Key not retained", ""],
      ["Enter", ""],
      ["Key not retained", ""],
      ["Text not retained", ""],
      ["Text not retained", ""],
      ["Selector input…", ""],
      ["Selector a…", ""],
      ["", "The action failed."],
      ["", "The action failed."],
    ]);
    expect(modernizeActivity(entries)).toEqual({ entries, changed: false });
  });

  test("old text that looks like a cleaned entry is not taken for one", () => {
    const old = (summary: string, detail: string) => ({
      id: "old",
      t: 1,
      kind: "browser-use",
      message: summary,
      summary,
      detail,
    });
    const { entries, changed } = modernizeActivity([
      old("Waited for page state", "Site secret-code-482913"),
      old("Found page elements", "Site secret-code-482913"),
      old("Found page elements", "Selector secret-code-482913"),
      old("Waited for page state", "Text not retained"),
    ]);
    expect(changed).toBe(true);
    expect(entries.map(({ detail }) => detail)).toEqual(Array(4).fill("Text not retained"));
    expect(JSON.stringify(entries)).not.toContain("482913");
    expect(modernizeActivity(entries)).toEqual({ entries, changed: false });
  });

  test("no value survives in a selector, however it is written", () => {
    const code = "493817";
    const opens = [
      "[",
      "(",
      ":is(",
      ":not(",
      "[x=",
      "[x='",
      '[x="',
      ":has-text(",
      "/*",
      "\\",
      "=",
      "'",
    ];
    const closes = ["", "]", ")", "'", '"', "*/", "\\]", "\\)", "]*/", ")*/", "']", ") b"];
    for (const first of opens) {
      for (const second of ["", ...opens]) {
        for (const close of closes) {
          for (const last of closes) {
            const selector = `a${first}${second}${close}${code}${last}`;
            const { detail } = entryOf("click", { selector });
            expect(detail, selector).toBe("Selector a…");
          }
        }
      }
    }
  });

  test("a selector that an earlier build cleaned badly is cleaned when it is read", () => {
    const entry = {
      ...entryOf("click", { selector: "a" }),
      detail: "Selector [data-x]*/a493817]",
      scrubbed: true,
    };
    const { entries, changed } = modernizeActivity([entry]);
    expect(changed).toBe(true);
    expect(entries[0]?.detail).toBe("Selector Element");
    expect(modernizeActivity(entries).changed).toBe(false);
  });

  test("what is written now is not changed when it is read again", () => {
    const failed = { ok: false, code: "TIMEOUT", error: "x" };
    const entries = [
      entryOf("press", { key: "+", modifiers: ["Control"] }),
      entryOf("press", { key: " ", modifiers: ["Control"] }),
      entryOf("hotkey", { keys: ["Control", "Shift", " "] }),
      entryOf("press", { key: "a" }),
      entryOf("hotkey", { keys: ["Control", "Shift", "k"] }),
      entryOf("find", { selector: "#a > b" }),
      entryOf("find", { text: "x" }),
      entryOf("wait", { url: "https://a.test/x" }, failed),
      entryOf("wait", {}),
      entryOf("scroll", { deltaY: 3 }),
      entryOf("dblclick", { selector: "[data-id='3']" }),
      entryOf("click", { selector: "text=1" }),
      entryOf("type", { selector: "#q", text: "x" }),
      entryOf("type", { text: "x" }),
    ];
    expect(entries[0]?.detail).toBe("Control++");
    expect(modernizeActivity(entries).entries).toBe(entries);
  });
});
