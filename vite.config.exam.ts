import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      ws: "/frontend/src/shared/runner/emptyNodeStub.ts",
    },
  },
  base: "/exam-assets/",
  clearScreen: false,
  server: {
    port: 1421,
    strictPort: true,
  },
  worker: {
    format: "es",
    rollupOptions: {
      output: {
        entryFileNames: "workers/[name]-[hash].js",
        chunkFileNames: "workers/[name]-[hash].js",
        assetFileNames: "workers/[name]-[hash][extname]",
      },
    },
  },
  build: {
    outDir: "dist/exam",
    emptyOutDir: true,
    sourcemap: false,
    assetsDir: "assets",
    rollupOptions: {
      input: "exam.html",
    },
  },
});
