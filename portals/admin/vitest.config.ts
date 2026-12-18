/**
 * vitest.config.ts - Runs the Admin portal regressions in an isolated DOM.
 * @package @vxture/admin
 * @layer Presentation
 * @category test-config
 * @author AI-Generated
 * @date 2026-12-18
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: {
    // Match the source aliases used by the portal.
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "@vxture-platform/shared": fileURLToPath(
        new URL("../../packages/shared/shared/src", import.meta.url),
      ),
      "@vxture/platform-browser": fileURLToPath(
        new URL("../../packages/platform/browser/src", import.meta.url),
      ),
    },
    dedupe: ["react", "react-dom"],
  },
  test: {
    environment: "jsdom",
    environmentOptions: {
      jsdom: { url: "https://admin-ui.invalid" },
    },
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./vitest.setup.ts"],
  },
});
