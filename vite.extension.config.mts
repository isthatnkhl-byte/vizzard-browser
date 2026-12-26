import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

const repoRoot = import.meta.dirname;

export default defineConfig({
  root: path.resolve(repoRoot, "extension"),
  publicDir: path.resolve(repoRoot, "public"),
  plugins: [react()],
  base: "./",
  resolve: {
    alias: {
      "@shared": path.resolve(repoRoot, "shared"),
      "@extsrc": path.resolve(repoRoot, "src/extension"),
    },
  },
  build: {
    outDir: path.resolve(repoRoot, "dist-extension"),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        sidepanel: path.resolve(repoRoot, "extension/sidepanel.html"),
        newtab: path.resolve(repoRoot, "extension/newtab.html"),
        background: path.resolve(repoRoot, "src/extension/background.ts"),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === "background" ? "background.js" : "assets/[name]-[hash].js",
      },
    },
  },
});
