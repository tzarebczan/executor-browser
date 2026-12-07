import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { build } from "vite";

const root = resolve(import.meta.dirname, "..");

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
