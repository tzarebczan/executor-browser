import { spawnSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const STATES = ["off", "error", "live", "active", "paused"] as const;

async function* walk(
  dir: string,
  extensions: ReadonlySet<string>,
  skip: ReadonlySet<string>,
): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skip.has(entry.name)) continue;
      yield* walk(join(dir, entry.name), extensions, skip);
    } else if (extensions.has(extname(entry.name))) {
      yield join(dir, entry.name);
    }
  }
}

async function readPngMeta(relativePath: string) {
  const bytes = await readFile(join(ROOT, relativePath));
  expect(bytes.subarray(1, 4).toString("ascii"), relativePath).toBe("PNG");
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    colourType: bytes.readUInt8(25),
  };
}

describe("security and shipped-asset invariants", () => {
  test("does not expose browser control to web pages", async () => {
    const manifest = JSON.parse(await readFile(join(ROOT, "public/manifest.json"), "utf8")) as {
      externally_connectable?: unknown;
    };
    const background = await readFile(join(ROOT, "src/background/index.ts"), "utf8");
    expect(manifest.externally_connectable).toBeUndefined();
    expect(background).not.toMatch(/onMessageExternal/);
    expect(background).not.toMatch(/pairFromWeb/);
  });

  test("asks for exactly these permissions", async () => {
    const manifest = JSON.parse(await readFile(join(ROOT, "public/manifest.json"), "utf8")) as {
      permissions: string[];
      host_permissions: string[];
      optional_host_permissions?: string[];
    };
    expect(manifest.permissions.toSorted()).toEqual([
      "alarms",
      "debugger",
      "scripting",
      "sidePanel",
      "storage",
      "tabGroups",
      "tabs",
    ]);
    expect(manifest.host_permissions).toEqual(["<all_urls>"]);
    expect(manifest.optional_host_permissions ?? []).toEqual([]);
    const readme = await readFile(join(ROOT, "README.md"), "utf8");
    for (const permission of [...manifest.permissions, "cookies"]) {
      expect(readme, permission).toContain(`\`${permission}\``);
    }
  });

  test("has the same id in every folder", async () => {
    const { key } = JSON.parse(await readFile(join(ROOT, "public/manifest.json"), "utf8")) as {
      key: string;
    };
    const der = Buffer.from(key, "base64");
    const format = { type: "spki", format: "der" } as const;
    expect(
      createPublicKey({ key: der, ...format })
        .export(format)
        .toString("base64"),
    ).toBe(key);
    // Chrome takes 16 bytes of the public key's SHA-256 and maps each half byte to a through p.
    const hash = createHash("sha256").update(der).digest("hex");
    const id = hash
      .slice(0, 32)
      .replace(/./g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
    expect(id).toBe("mkdddjbiklcnaofhgcbkgeojlgmcigib");
    expect(await readFile(join(ROOT, "README.md"), "utf8")).toContain(id);
  });

  test("no tracked text file contains a private key marker", () => {
    // Ask Git to skip binary files and print only paths, never matched lines.
    const marker = ["PRIVATE", "KEY"].join(" ");
    const scan = spawnSync("git", ["grep", "-I", "-l", "-z", "-F", "-e", marker, "--", "."], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(scan.error).toBeUndefined();
    expect(scan.status, scan.stderr || scan.stdout.split("\0").join("\n")).toBe(1);
  });

  test("asks for cookies only when the user wants them synced", async () => {
    const manifest = JSON.parse(await readFile(join(ROOT, "public/manifest.json"), "utf8")) as {
      permissions: string[];
      optional_permissions: string[];
    };
    expect(manifest.permissions).not.toContain("cookies");
    expect(manifest.optional_permissions).toEqual(["cookies"]);
  });

  test("uses one owned-tab source for both UI status and remote tools", async () => {
    const background = await readFile(join(ROOT, "src/background/index.ts"), "utf8");
    expect(background).toContain('from "../implementation/browser-tools.ts"');
    expect(background).not.toMatch(/async function listAgentTabs/);
    expect(background).not.toMatch(/chrome\.windows\.getAll/);
  });

  test("does not truncate screenshot results", async () => {
    const channel = await readFile(join(ROOT, "src/implementation/channel.ts"), "utf8");
    expect(channel).not.toMatch(/delete payload\._fullDataUrl/);
    expect(channel).not.toMatch(/payload\.dataUrl\s*=/);
  });

  test("reports the shipped version from the manifest, never a hand-written copy", async () => {
    for (const file of [
      "src/implementation/channel.ts",
      "src/implementation/browser-identity.ts",
      "src/background/index.ts",
      "src/panel/App.tsx",
      "sidebar.html",
    ]) {
      const source = await readFile(join(ROOT, file), "utf8");
      expect(source, file).not.toMatch(/version:\s*["']\d+\.\d+\.\d+["']/);
      expect(source, file).not.toMatch(/v\d+\.\d+\.\d+/);
    }
    const chromeLive = await readFile(join(ROOT, "src/implementation/chrome-live.ts"), "utf8");
    expect(chromeLive).toContain("chrome.runtime.getManifest().version");
    const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
      version?: string;
    };
    const manifest = JSON.parse(await readFile(join(ROOT, "public/manifest.json"), "utf8")) as {
      version?: string;
    };
    expect(pkg.version).toBe(manifest.version);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("activity entries and UI do not leak bridge or reverse-channel jargon", async () => {
    for (const file of ["src/implementation/channel.ts", "src/implementation/activity.ts"]) {
      const text = await readFile(join(ROOT, file), "utf8");
      for (const [, message] of text.matchAll(/message:\s*(["`])([^"`]*)\1/g)) {
        expect(message, file).not.toMatch(/reverse|bridge/i);
      }
      for (const [, summary] of text.matchAll(/(?:summary|detail):\s*"([^"]*)"/g)) {
        expect(summary, file).not.toMatch(/reverse|bridge/i);
      }
    }

    const panel = await readFile(join(ROOT, "src/panel/App.tsx"), "utf8");
    const allowed = new Set(['"reverse"', '"bridge-missing"', '"/api/browser-bridge/mcp"']);
    for (const line of panel.split("\n")) {
      if (/^\s*(\/\/|\*|\/\*|import\b)/.test(line)) continue;
      for (const literal of line.match(/"[^"\n]*"/g) ?? []) {
        if (/reverse|bridge/i.test(literal)) {
          expect(allowed.has(literal), `leaked literal ${literal}`).toBe(true);
        }
      }
    }
  });

  test("status icons exist as RGBA PNGs and badge text is never painted", async () => {
    for (const size of [16, 48, 128]) {
      const meta = await readPngMeta(`public/icons/icon${size}.png`);
      expect(meta).toEqual({ width: size, height: size, colourType: 6 });
    }
    for (const state of STATES) {
      for (const size of [16, 48]) {
        const meta = await readPngMeta(`public/icons/icon${size}-${state}.png`);
        expect(meta).toEqual({ width: size, height: size, colourType: 6 });
      }
    }
    const chromeLive = await readFile(join(ROOT, "src/implementation/chrome-live.ts"), "utf8");
    const badgeWrites = [...chromeLive.matchAll(/setBadgeText\(\{\s*text:\s*([^}]+?)\s*\}\)/g)];
    expect(badgeWrites.length).toBeGreaterThan(0);
    for (const [, value] of badgeWrites) {
      expect(value).toBe('""');
    }
    expect(chromeLive).not.toMatch(/setBadgeBackgroundColor/);
  });

  test("the mark is the product's, not a look-alike", async () => {
    // The icon source is kept next to the generator, and the panel draws the same shapes.
    const mark = await readFile(join(ROOT, "design/source/tank-mark.svg"), "utf8");
    const brand = await readFile(join(ROOT, "src/ui/components/brand.tsx"), "utf8");
    const generator = await readFile(join(ROOT, "design/make-icons.py"), "utf8");
    for (const shape of ["M11 25h10", "#0b0d10", "#f2a65a"]) {
      expect(mark).toContain(shape);
      expect(brand).toContain(shape);
    }
    expect(generator).toMatch(/GROUND = \(11, 13, 16, 255\)/);
    expect(generator).toMatch(/AMBER = \(242, 166, 90, 255\)/);
    for (const googleColour of ["8ab4f8", "34a853", "ea4335"]) {
      expect(generator).not.toMatch(new RegExp(googleColour, "i"));
    }
  });

  test("ships no private hostnames outside the public examples", async () => {
    const examples = new Set([
      "box.ts.net",
      "my-box.tail0000.ts.net",
      "printer.local",
      "corp.internal",
      "executor.internal",
    ]);
    const privateHost =
      /\b(?:[a-z\d-]+\.)+(?:ts\.net|home\.arpa|lan|internal|local)\b(?!\.[a-z\d-])/gi;
    const offenders: string[] = [];
    for await (const file of walk(
      ROOT,
      new Set([".ts", ".tsx", ".js", ".html", ".css", ".json", ".md"]),
      new Set(["node_modules", ".git", ".claude", "extension", "dist"]),
    )) {
      const text = await readFile(file, "utf8");
      for (const [match] of text.matchAll(privateHost)) {
        const host = match.toLowerCase();
        // Property names in code and documentation.
        if (host === "chrome.storage.local" || host === "page.local") continue;
        if (!examples.has(host)) offenders.push(file.slice(ROOT.length));
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no markup or stylesheet pulls an asset over the network, and Geist fonts are vendored", async () => {
    const offenders: string[] = [];
    for await (const file of walk(
      ROOT,
      new Set([".html", ".css"]),
      new Set(["node_modules", ".git", ".claude", "fonts"]),
    )) {
      const text = await readFile(file, "utf8");
      for (const match of text.matchAll(/(?:href|src)\s*=\s*["']https?:\/\/[^"']+["']/gi)) {
        offenders.push(`${file.slice(ROOT.length)}: ${match[0]}`);
      }
      for (const match of text.matchAll(/url\(\s*["']?https?:\/\/[^)"']+/gi)) {
        offenders.push(`${file.slice(ROOT.length)}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);

    const css = await readFile(join(ROOT, "src/ui/styles/globals.css"), "utf8");
    expect(css).toMatch(/@font-face/);
    for (const font of ["geist-sans.woff2", "geist-mono.woff2"]) {
      expect(css).toContain(font);
      await access(join(ROOT, "public/fonts", font));
    }
  });
});
