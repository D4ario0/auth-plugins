import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: {
      "index": "src/index.ts",
      "client": "src/client.ts",
      "organization/index": "src/organization/index.ts",
      "organization/client": "src/organization/client.ts",
      "subscription/index": "src/subscription/index.ts",
      "subscription/client": "src/subscription/client.ts",
      "authorized-device/index": "src/authorizedDevice/index.ts",
      "authorized-device/client": "src/authorizedDevice/client.ts",
      "durable-object": "src/adapter/secondaryStorage/DurableObject.ts",
    },
    format: "esm",
    dts: true,
    platform: "neutral",
    fixedExtension: false,
    // Types only. Inlined, they come out broken.
    deps: { neverBundle: ["@cloudflare/workers-types"] },
  },
  test: {
    projects: [
      { test: { name: "node", include: ["test/*.test.ts"] } },
      {
        plugins: [
          cloudflareTest({
            main: "./test/workerd/_worker.ts",
            miniflare: {
              compatibilityDate: "2026-12-01",
              compatibilityFlags: ["nodejs_als"],
              durableObjects: {
                AUTH: { className: "Auth", useSQLite: true },
                AUTH_STORAGE: { className: "AuthStorage", useSQLite: true },
              },
            },
          }),
        ],
        test: { name: "workerd", include: ["test/workerd/*.test.ts"] },
      },
    ],
  },
});
