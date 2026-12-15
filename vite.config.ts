import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig(({ mode }) => ({
  base: mode === "production" ? "./" : "/",
  plugins: [
    react(),
    VitePWA({
      // The app listens for controller changes before registering the worker.
      injectRegister: false,
      strategies: "injectManifest",
      srcDir: "src",
      filename: "service-worker.ts",
      manifest: {
        name: "Better ePub",
        short_name: "Better ePub",
        description: "A private, local-first EPUB reader.",
        theme_color: "#f8f7f2",
        background_color: "#f8f7f2",
        display: "standalone",
        start_url: "./",
        scope: "./",
        categories: ["books", "education", "productivity"],
        icons: [
          { src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }
        ],
        file_handlers: [
          {
            action: "./?import=epub",
            accept: { "application/epub+zip": [".epub"] }
          }
        ],
        share_target: {
          action: "./?share-target=epub",
          method: "POST",
          enctype: "multipart/form-data",
          params: {
            files: [{ name: "epubs", accept: ["application/epub+zip", ".epub"] }]
          }
        }
      },
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,woff2,webp}"]
      },
      devOptions: {
        enabled: true,
        type: "module"
      }
    })
  ],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"]
  }
}));
