import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { build } from "vite";
import { readDeskOrigins } from "./desk-origins.ts";

const root = resolve(import.meta.dirname, "..");
const { values: asked } = parseArgs({
  options: {
    /** For everybody: a setting of this computer stays out of it, also one from a `.env` file. */
    release: { type: "boolean", default: false },
    /** Another folder than `extension/`. What is in it stays. */
    out: { type: "string" },
  },
});
const outDir = asked.out === undefined ? "extension" : resolve(asked.out);
const deskOrigins = asked.release ? [] : readDeskOrigins(process.env.DESK_ORIGINS);

await build({
  configFile: false,
  root,
  base: "./",
  publicDir: "public",
  plugins: [react(), tailwindcss()],
  build: {
    outDir,
    emptyOutDir: asked.out === undefined,
    target: "chrome116",
    sourcemap: false,
    rollupOptions: {
      input: {
        sidebar: resolve(root, "sidebar.html"),
        options: resolve(root, "options.html"),
      },
    },
  },
});

await build({
  configFile: false,
  root,
  publicDir: false,
  define: { "import.meta.env.DESK_ORIGINS": JSON.stringify(deskOrigins.join(",")) },
  build: {
    outDir,
    emptyOutDir: false,
    target: "chrome116",
    sourcemap: false,
    lib: {
      entry: resolve(root, "src/background/index.ts"),
      formats: ["es"],
      fileName: () => "background.js",
    },
    rolldownOptions: {
      output: {
        codeSplitting: false,
      },
    },
  },
});

console.log(
  deskOrigins.length > 0
    ? `Google sign-ins come back to ${deskOrigins.join(", ")}`
    : "No Desk is named: Google sign-ins do not come back by themselves",
);
