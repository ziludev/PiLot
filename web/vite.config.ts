import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const target = process.env.PILOT_BRIDGE_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target,
        changeOrigin: true,
      },
      "/ws": {
        target: target.replace(/^http/, "ws"),
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
