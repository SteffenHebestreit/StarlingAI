import { defineConfig } from "vite";

// The avatar for a page that is no part of the app, as one plain script beside it: dist/ai-avatar.js
// (src/avatar/avatarElement.ts). Built after the app, whose folder it must neither empty nor fill again.
export default defineConfig({
  build: {
    lib: { entry: "src/avatar/avatarElement.ts", formats: ["iife"], name: "aiAvatar", fileName: () => "ai-avatar.js" },
    target: "es2022",
    emptyOutDir: false,
    copyPublicDir: false,
  },
});
