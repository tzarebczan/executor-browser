import { BRIDGE_MCP_PATH } from "../contracts/protocol.ts";

export function executorOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function hostLabel(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function shortHost(url: string | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (isLoopbackHost(parsed.hostname)) return parsed.host;
    if (parsed.hostname.endsWith(".ts.net")) {
      return parsed.hostname.split(".")[0] || parsed.host;
    }
    return parsed.hostname;
  } catch {
    return url;
  }
}

export function agentMcpUrl(url: string | undefined): string {
  const origin = executorOrigin(url);
  return origin ? `${origin}${BRIDGE_MCP_PATH}` : BRIDGE_MCP_PATH;
}

export function tokensUrl(url: string | undefined): string | null {
  const origin = executorOrigin(url);
  if (!origin) return null;
  if (isLoopbackHost(new URL(origin).hostname)) return null;
  return `${origin}/account/tokens`;
}

export function keyHelpLine(url: string | undefined): string {
  if (!executorOrigin(url)) return "";
  if (!tokensUrl(url)) {
    return "This computer's server uses its own API key. Copy the instructions and give them to an agent here.";
  }
  return "Create a key for your organization, then paste it here.";
}

export function keyHandoff(url: string | undefined): string {
  const origin = executorOrigin(url);
  if (!origin) return "";
  const tokens = tokensUrl(url);
  if (!tokens) {
    return [
      `The Tank Browser extension is pointed at ${origin}. It needs the API key of that local server.`,
      "Read that key on this machine and give it to me once. Do not save it in a file.",
    ].join("\n\n");
  }
  return [
    `The Tank Browser extension found ${origin} and is waiting for an API key.`,
    `Open ${tokens} while I am signed in. Create a personal access token and pin it to the organization I use there.`,
    "Give me the token once so I can paste it into the extension. Do not save it in a file.",
  ].join("\n\n");
}
