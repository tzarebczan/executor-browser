import { describe, expect, test } from "vitest";
import {
  agentMcpUrl,
  keyHandoff,
  keyHelpLine,
  shortHost,
  tokensUrl,
} from "../src/implementation/key-help.ts";

const hosted = "https://executor.example:8445";

describe("key-help", () => {
  test("a hosted Executor links to its tokens page", () => {
    expect(tokensUrl(hosted)).toBe(`${hosted}/account/tokens`);
    expect(keyHelpLine(hosted)).toMatch(/Create a key for your organization/);
    const handoff = keyHandoff(hosted);
    expect(handoff).toContain(hosted);
    expect(handoff).toMatch(/\/account\/tokens/);
    expect(handoff).toMatch(/pin it to the organization/i);
    expect(handoff).not.toMatch(/exp_|api[_ ]?key\s*[:=]/i);
    expect(shortHost(hosted)).toBe("executor.example");
    expect(shortHost("https://app.executor.sh")).toBe("app.executor.sh");
    expect(shortHost("https://my-box.tail0000.ts.net:8445")).toBe("my-box");
    expect(agentMcpUrl(hosted)).toBe(`${hosted}/api/browser-bridge/mcp`);
  });

  test("a loopback Executor does not link to a tokens page it does not have", () => {
    expect(tokensUrl("http://127.0.0.1:4312")).toBeNull();
    expect(tokensUrl("http://localhost:4312/browsers")).toBeNull();
    expect(tokensUrl("http://[::1]:4312")).toBeNull();
    expect(shortHost("http://127.0.0.1:4312")).toBe("127.0.0.1:4312");
    expect(shortHost("http://[::1]:4312")).toBe("[::1]:4312");
    expect(keyHelpLine("http://127.0.0.1:4312")).toMatch(/own API key/);
    const handoff = keyHandoff("http://127.0.0.1:4312");
    expect(handoff).toContain("127.0.0.1:4312");
    expect(handoff).not.toMatch(/account\/tokens/);
  });

  test("an empty or unusable address produces no handoff", () => {
    expect(tokensUrl("")).toBeNull();
    expect(tokensUrl("not a url")).toBeNull();
    expect(keyHandoff("")).toBe("");
    expect(keyHandoff("chrome-extension://abc")).toBe("");
  });
});
