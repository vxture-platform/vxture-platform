/**
 * Transitional Runtime turn contract; no unattended delegation or token export.
 * @package @vxture/service-runtime-gateway
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-12-01
 */
export interface RuntimeTurn {
  taskId: string;
  projectId: string;
  productCode: string;
  capability: string;
  objective: string;
  constraints: string[];
  context: {
    type: string;
    name: string;
    content:
      | string
      | { kind: "text"; text: string; truncated?: boolean }
      | { kind: "unavailable"; reason: string };
    origin: Record<string, unknown>;
  }[];
  messages: Record<string, unknown>[];
  tools: {
    id: string;
    description?: string;
    parameters?: Record<string, unknown>;
  }[];
  skills?: { name: string; description: string }[];
  revision?: { round: number; failures: unknown[] };
}
export interface RuntimeAtlasResult {
  message: {
    content: string;
    toolCalls?: {
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }[];
    reasoning?: Record<string, unknown>;
  };
  finishReason?: string;
}
export interface RuntimeTransport {
  invoke(
    request: RuntimeTurn,
    chat: Record<string, unknown>,
  ): Promise<RuntimeAtlasResult>;
}
export class RuntimeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryable: boolean,
    readonly resumeHint?: string,
  ) {
    super(code);
  }
}
