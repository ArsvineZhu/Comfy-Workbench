import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, searchForWorkspaceRoot } from "vite";

export default defineConfig({
  clearScreen: false,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  worker: {
    format: "es",
  },
  server: {
    strictPort: true,
    fs: {
      allow: [searchForWorkspaceRoot(fileURLToPath(new URL(".", import.meta.url)))],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("/react/") || id.includes("/react-dom/") || id.includes("/scheduler/")) {
            return "vendor-react";
          }
          if (
            id.includes("/@radix-ui/") ||
            id.includes("/@dnd-kit/") ||
            id.includes("/lucide-react/")
          ) {
            return "vendor-ui";
          }
          if (id.includes("/@tanstack/") || id.includes("/@wailsio/")) {
            return "vendor-runtime";
          }
          return undefined;
        },
      },
    },
  },
});
