import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.OBOT_STUDIO_PORT ?? 5174),
    fs: { allow: [repo] },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) return "react";
          if (id.includes("@microsoft/agent-host-protocol")) return "ahp";
          if (id.includes("qrcode-generator")) return "qr";
          return undefined;
        },
      },
    },
  },
  define: {
    __OBOT_API__: JSON.stringify(process.env.OBOT_API ?? ""),
    __OBOT_AHP__: JSON.stringify(process.env.OBOT_AHP ?? ""),
  },
});
