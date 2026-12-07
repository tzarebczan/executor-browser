import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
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
        sidebar: resolve(import.meta.dirname, "sidebar.html"),
        options: resolve(import.meta.dirname, "options.html"),
      },
    },
  },
});
