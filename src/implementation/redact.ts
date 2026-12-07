const MAX_TEXT_LENGTH = 2000;

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(bearer|basic|token|digest)(\s+)[a-z0-9._~+\-/]+=*/gi, "$1$2[redacted]"],
  [/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[redacted]"],
  [
    /\b((?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|secret|password|passwd|pwd|token|signature|sig|auth|session[_-]?id|code)["']?\s*[=:]\s*["']?)[^\s"'&#,;)}\]]+/gi,
    "$1[redacted]",
  ],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@"],
  [/\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)\b/g, "[redacted-jwt]"],
  [/\b(?:ex|sk|pk|ghp|gho|ghu|ghs)_[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]"],
];

export function redactText(value: unknown, max = MAX_TEXT_LENGTH): string {
  let out = String(value ?? "");
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.slice(0, max);
}

export function redactUrl(value: unknown): string {
  const raw = String(value ?? "");
  try {
    const url = new URL(raw);
    url.search = "";
    url.hash = "";
    url.username = "";
    url.password = "";
    return redactText(url.toString(), MAX_TEXT_LENGTH);
  } catch {
    return redactText(raw.split(/[?#]/, 1)[0] || raw, MAX_TEXT_LENGTH);
  }
}
