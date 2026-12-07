import { describe, expect, test } from "vitest";
import { redactText, redactUrl } from "../src/implementation/redact.ts";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.Sf-KxwRJSM";

describe("redact", () => {
  test("strips credential-shaped substrings from captured text", () => {
    expect(redactText("Authorization: Bearer sk-abc123.def")).toBe(
      "Authorization: Bearer [redacted]",
    );
    expect(redactText("GET /cb?code=xyz123&state=ok")).toBe("GET /cb?code=[redacted]&state=ok");
    expect(redactText(`decoded ${JWT} ok`)).toMatch(/\[redacted-jwt\]/);
  });

  test("covers authorization schemes beyond Bearer", () => {
    expect(redactText("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic [redacted]");
    expect(redactText("Authorization: Token abc123")).toBe("Authorization: Token [redacted]");
  });

  test("redacts credential assignments wherever they appear, not only in a query string", () => {
    for (const line of [
      "config api_key=sk_live_secret loaded",
      'body {"client_secret": "shhh"}',
      "env PASSWORD:hunter2",
      `header id_token=${JWT}`,
    ]) {
      const out = redactText(line);
      expect(out).not.toMatch(/sk_live_secret|shhh|hunter2/);
      expect(out).not.toContain(JWT);
    }
  });

  test("strips credentials carried in URL userinfo", () => {
    expect(redactUrl("https://admin:hunter2@internal.test/status?x=1")).toBe(
      "https://internal.test/status",
    );
    expect(redactText("fetching https://admin:hunter2@internal.test/")).not.toContain("hunter2");
  });

  test("keeps ordinary console output intact", () => {
    expect(redactText("render complete in 42ms")).toBe("render complete in 42ms");
  });

  test("caps captured text length", () => {
    expect(redactText("x".repeat(5000)).length).toBe(2000);
    expect(redactText("x".repeat(5000), 500).length).toBe(500);
  });

  test("reduces request URLs to origin and path", () => {
    expect(redactUrl("https://api.test/v1/items?api_key=secret#frag")).toBe(
      "https://api.test/v1/items",
    );
    expect(redactUrl("not a url?token=secret")).toBe("not a url");
  });

  test("never returns a query string, whatever the parameter is named", () => {
    const out = redactUrl("https://api.test/x?unexpected_credential=abc&b=2");
    expect(out.includes("abc")).toBe(false);
    expect(out.includes("?")).toBe(false);
  });
});
