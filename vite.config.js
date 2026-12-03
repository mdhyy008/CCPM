import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  clearScreen: false,
  server: {
    port: 15321,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"]
    }
  },
  build: {
    outDir: "dist",
    target: "es2021",
    rollupOptions: {
      input: {
        main: resolve(process.cwd(), "index.html"),
        observer: resolve(process.cwd(), "observer.html"),
        version: resolve(process.cwd(), "version.html"),
        model: resolve(process.cwd(), "model.html")
      }
    }
  }
});
