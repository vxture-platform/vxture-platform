/**
 * Shared exact conversion for tenant and operations model measurements.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category calculation
 * @author AI-Generated
 * @date 2026-11-30
 */
export interface TokenCreditRate {
  inputMicroPer1k: bigint;
  outputMicroPer1k: bigint;
  cacheWriteMicroPer1k: bigint;
  cacheReadMicroPer1k: bigint;
  rerankMicroPerCandidate: bigint;
  parseMicroPerPage: bigint;
}
/** @param tokens Non-overlapping raw tokens. @param rate Immutable rate snapshot. @param extras Non-token model units. @returns Exact microcredits; only sub-microcredit dust is rounded down. */
export function calculateTokenCreditsMicro(
  tokens: {
    input: bigint;
    output: bigint;
    cacheWrite: bigint;
    cacheRead: bigint;
  },
  rate: TokenCreditRate,
  extras: {
    rerankCandidates?: number | bigint;
    parsePages?: number | bigint;
  } = {},
): bigint {
  const perToken =
    tokens.input * rate.inputMicroPer1k +
    tokens.output * rate.outputMicroPer1k +
    tokens.cacheWrite * rate.cacheWriteMicroPer1k +
    tokens.cacheRead * rate.cacheReadMicroPer1k;
  return (
    perToken / 1000n +
    BigInt(extras.rerankCandidates ?? 0) * rate.rerankMicroPerCandidate +
    BigInt(extras.parsePages ?? 0) * rate.parseMicroPerPage
  );
}
