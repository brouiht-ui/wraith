import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // The SDK lives next door and is imported as source.
  server: { fs: { allow: [".."] } },
  build: { target: "es2022" },
});
