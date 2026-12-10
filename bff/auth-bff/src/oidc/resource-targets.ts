/**
 * Resolve shared-service identity policy and registered product origins.
 * @package @vxture/bff-auth
 * @layer Application
 * @category identity
 * @author AI-Generated
 * @date 2026-12-10
 */
import { isIP } from "node:net";
// ⚠️ Cross-layer reference: consume the infrastructure-owned configuration schema.
import { authSchema, type AuthConfig } from "@vxture/core-config";

export type SharedResourceTarget =
  AuthConfig["AUTH_SHARED_RESOURCE_TARGETS"][number];

/**
 * Read the existing default policy when older direct constructors omit config.
 * @returns Default resource identities with customer OBO authority only.
 */
export function defaultResourceTargets(): SharedResourceTarget[] {
  return authSchema.shape.AUTH_SHARED_RESOURCE_TARGETS.parse(undefined);
}

/**
 * Extract exact HTTPS origins from the authenticated client's existing redirects.
 * @param redirects Registered redirects, never a request-body origin list.
 * @returns A bounded unique origin list, or null for invalid/unusable metadata.
 */
export function trustedProductOrigins(redirects: unknown): string[] | null {
  if (
    !Array.isArray(redirects) ||
    redirects.length === 0 ||
    redirects.length > 64
  )
    return null;
  const origins = new Set<string>();
  for (const redirect of redirects) {
    if (typeof redirect !== "string" || redirect.length > 2048) return null;
    try {
      const url = new URL(redirect);
      // Existing clients may also register native schemes or local development
      // callbacks. They remain valid client metadata, but confer no source trust.
      if (url.protocol !== "https:") continue;
      if (
        url.username ||
        url.password ||
        url.hash ||
        isIP(url.hostname) !== 0 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(
          url.hostname,
        ) ||
        /(?:^|\.)(?:localhost|local|internal|localdomain|lan|home)$/u.test(
          url.hostname,
        )
      )
        return null;
      origins.add(url.origin);
    } catch {
      return null;
    }
  }
  return origins.size > 0 && origins.size <= 16 ? [...origins].sort() : null;
}
