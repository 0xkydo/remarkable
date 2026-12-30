import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./",
  build: { target: "es2022", assetsDir: "assets", sourcemap: false },
  server: { port: 5273, strictPort: false },
});
