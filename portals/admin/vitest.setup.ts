/**
 * vitest.setup.ts - Provides React's act environment and requires HTTP fixtures.
 * @package @vxture/admin
 * @layer Presentation
 * @category test-config
 * @author AI-Generated
 * @date 2026-12-18
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// API tests stub fetch explicitly so a missing fixture cannot reach a real BFF.
globalThis.fetch = () =>
  Promise.reject(new Error("Admin tests require a fetch fixture"));
