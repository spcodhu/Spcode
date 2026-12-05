import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Super Agent V2 chat-first Web 控制台；独立构建，由服务端静态托管。 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 47832,
    proxy: {
      "/api": { target: "http://127.0.0.1:47831", changeOrigin: true, ws: true },
    },
  },
});