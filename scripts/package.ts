import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const extensionDir = join(root, "extension");
const distDir = join(root, "dist");
const skipCheck = process.argv.includes("--skip-check");

const stepCmd = skipCheck ? ["scripts/build.ts"] : ["run", "check"];
const buildResult = spawnSync("bun", stepCmd, {
  cwd: root,
  stdio: "inherit",
  // The release is for everybody: a setting of this computer stays out of it.
  env: { ...process.env, DESK_ORIGINS: "" },
});
if (buildResult.error) {
  throw buildResult.error;
}
if ((buildResult.status ?? 1) !== 0) {
  process.exit(buildResult.status ?? 1);
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
const manifest = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")) as {
  version?: string;
  manifest_version?: number;
};

const version = manifest.version?.trim();
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error(`Invalid manifest version: ${String(manifest.version)}`);
}
if (pkg.version !== version) {
  throw new Error(`Version mismatch: package.json (${pkg.version}) !== manifest.json (${version})`);
}
if (manifest.manifest_version !== 3) {
  throw new Error(`Expected manifest_version 3, got ${String(manifest.manifest_version)}`);
}

const requiredFiles = [
  "manifest.json",
  "background.js",
  "sidebar.html",
  "options.html",
  "icons/icon16.png",
  "icons/icon48.png",
  "icons/icon128.png",
];
for (const rel of requiredFiles) {
  if (!existsSync(join(extensionDir, rel))) {
    throw new Error(`Missing required built extension file: ${rel}`);
  }
}

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full));
    else results.push(full);
  }
  return results;
}

const builtFiles = walkFiles(extensionDir)
  .map((full) => relative(extensionDir, full).replaceAll("\\", "/"))
  .filter((rel) => !rel.endsWith(".DS_Store"))
  .sort();

const mapFiles = builtFiles.filter((file) => file.endsWith(".map"));
if (mapFiles.length > 0) {
  throw new Error(`Unexpected sourcemap files in extension/: ${mapFiles.join(", ")}`);
}

mkdirSync(distDir, { recursive: true });
const archiveName = `executor-browser-v${version}.zip`;
const archivePath = join(distDir, archiveName);
if (existsSync(archivePath)) {
  rmSync(archivePath);
}

const pythonScript = `
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
files = sys.argv[3:]
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for rel in files:
        info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
        info.create_system = 3
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        with open(os.path.join(src, rel), "rb") as fh:
            zf.writestr(info, fh.read())
`;

const pyResult = spawnSync(
  "python3",
  ["-c", pythonScript, extensionDir, archivePath, ...builtFiles],
  {
    cwd: root,
    stdio: "inherit",
  },
);
if (pyResult.error) {
  throw new Error(
    `python3 is required to build a reproducible release zip (${pyResult.error.message})`,
  );
}
if ((pyResult.status ?? 1) !== 0) {
  throw new Error(`python3 reproducible zip failed with exit code ${String(pyResult.status)}`);
}

const bytes = readFileSync(archivePath);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const checksumPath = `${archivePath}.sha256`;
writeFileSync(checksumPath, `${sha256}  ${archiveName}\n`, "utf8");

const sizeKb = (statSync(archivePath).size / 1024).toFixed(1);
console.log(`Packaged ${archivePath} (${sizeKb} KB, ${builtFiles.length} files)`);
console.log(`SHA-256: ${sha256}`);
