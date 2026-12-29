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
});
