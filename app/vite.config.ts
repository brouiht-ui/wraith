import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // The SDK lives next door and is imported as source.
  // The history and Zama functions only exist on the hosted site; a local preview borrows them.
  server: { fs: { allow: [".."] }, proxy: { "/logs": { target: "https://wraithbnb.com", changeOrigin: true }, "/zama": { target: "https://wraithbnb.com", changeOrigin: true } } },
  build: { target: "es2022" },
});
