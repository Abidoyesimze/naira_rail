import tailwindcss from "@tailwindcss/vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

// Dev runs on https://localhost (the smart-account kit's RPC client refuses
// plain http) and proxies /api to the payout service and /agent-api to the
// agent, the same path layout
// as production.
//
// Browsers block passkeys on pages with certificate errors, so run
// `pnpm cert` once and import the CA it makes (see scripts/dev-cert.sh).
// Without it, a throwaway self-signed certificate is used.
const cert = new URL("./.cert/", import.meta.url);
const localCert = existsSync(new URL("localhost.crt", cert))
  ? { cert: readFileSync(new URL("localhost.crt", cert)), key: readFileSync(new URL("localhost.key", cert)) }
  : null;
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    ...(localCert ? [] : [basicSsl()]),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["icon.svg", "apple-touch-icon.png"],
      manifest: {
        name: "NairaRail",
        short_name: "NairaRail",
        description: "Let your AI agent pay Nigerian bank accounts, within limits you set on-chain.",
        theme_color: "#0B0B0B",
        background_color: "#0B0B0B",
        display: "standalone",
        start_url: "/app",
        scope: "/",
        icons: [
          { src: "icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png" },
          { src: "icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // Never cache API calls: balances and payouts must be live.
        navigateFallbackDenylist: [/^\/api\//, /^\/agent-api\//],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
      },
    }),
  ],
  define: { global: "globalThis" },
  server: {
    ...(localCert ? { https: localCert } : {}),
    proxy: {
      "/api": { target: "http://localhost:8787", changeOrigin: true, rewrite: (p) => p.replace(/^\/api/, "") },
      "/agent-api": { target: "http://localhost:8788", changeOrigin: true, rewrite: (p) => p.replace(/^\/agent-api/, "") },
    },
  },
});
