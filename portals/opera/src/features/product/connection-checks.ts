/**
 * Match observed sign-ins to one environment and identity surface.
 * @package @vxture/opera
 * @layer Presentation
 * @category Features - Product
 * @author AI-Generated
 * @date 2026-11-29
 */

export interface ClientLoginEvidence {
  clientId: string;
  realm: string;
  releaseChannel: string;
  lastLoginAt: string | null;
}

/**
 * Return evidence only for the exact registered connection.
 * @param client - Current client binding.
 * @param evidence - Platform-observed sign-ins.
 * @returns Observed login time, or null when not yet verified.
 */
export function connectionLogin(
  client: { clientId: string; realm?: string; releaseChannel?: string },
  evidence: readonly ClientLoginEvidence[],
): string | null {
  return (
    evidence.find(
      (row) =>
        row.clientId === client.clientId &&
        row.realm === (client.realm ?? "customer") &&
        row.releaseChannel === (client.releaseChannel ?? "stable"),
    )?.lastLoginAt ?? null
  );
}
