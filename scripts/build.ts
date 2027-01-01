import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { build } from "vite";
import { readDeskOrigins } from "./desk-origins.ts";

const root = resolve(import.meta.dirname, "..");
const deskOrigins = readDeskOrigins(process.env.DESK_ORIGINS);

await build({
  configFile: false,
  root,
  base: "./",
  publicDir: "public",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "extension",
    emptyOutDir: true,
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
  define: { "import.meta.env.DESK_ORIGINS": JSON.stringify(deskOrigins) },
  build: {
    outDir: "extension",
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
    : "DESK_ORIGINS is not set: Google sign-ins do not come back by themselves",
);
