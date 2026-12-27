import { defineConfig } from "vite";

// The avatar for a page that is no part of the app, as one plain script beside it: dist/ai-avatar.js
// (src/avatar/avatarElement.ts). Built after the app, whose folder it must neither empty nor fill again.
export default defineConfig({
  plugins: [{
    // It has umlauts in it, and the page that loads it may be written in another encoding.
    name: "ascii-only",
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === "chunk") file.code = file.code.replace(/[^\x00-\x7f]/g, (sign) => `\\u${sign.charCodeAt(0).toString(16).padStart(4, "0")}`);
      }
    },
  }],
  build: {
    lib: { entry: "src/avatar/avatarElement.ts", formats: ["iife"], name: "aiAvatar", fileName: () => "ai-avatar.js" },
    target: "es2022",
    emptyOutDir: false,
    copyPublicDir: false,
  },
});
