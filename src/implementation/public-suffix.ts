import { getPublicSuffix } from "tldts";

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** The host as a browser writes it: lower case, ASCII, without a final dot. Null: not a bare host. */
function canonicalHost(text: string): string | null {
  if (!text || /[\s/\\?#@:*%[\]]/.test(text)) return null;
  try {
    const host = new URL(`https://${text}`).hostname.replace(/\.$/, "");
    return host && !host.split(".").includes("") ? host : null;
  } catch {
    return null;
  }
}

/**
 * Whether anyone can register names right under this domain: `com`, `co.uk`, `github.io`. The list is
 * the whole Public Suffix List, its private part included. A domain that can't be read counts as one,
 * so that no cookie is taken for it.
 */
export function isPublicSuffix(domain: string): boolean {
  const host = canonicalHost(domain.replace(/^\./, ""));
  if (host === null) return true;
  if (IPV4.test(host)) return false;
  return getPublicSuffix(host, { allowPrivateDomains: true }) === host;
}

/**
 * Whether a cookie claims every site under a public suffix. One that is only for the host itself does
 * not: `github.io` may keep its own cookies, and they reach nobody else (RFC 6265, 5.3, step 5).
 */
export const coversPublicSuffix = (cookie: {
  readonly domain: string;
  readonly hostOnly: boolean;
}): boolean => !cookie.hostOnly && isPublicSuffix(cookie.domain);
