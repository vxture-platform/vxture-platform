/**
 * Product-authorized document editing and synchronous save delivery contracts.
 * @package @vxture/service-office
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-12-09
 */
export interface OfficeCaller {
  userId: string;
  tenantId: string;
  workspaceId: string;
  productCode: string;
  clientId: string;
  releaseChannel: "stable" | "beta" | "canary";
}

export interface OfficePermissions {
  download?: boolean;
  print?: boolean;
  copy?: boolean;
  comment?: boolean;
  review?: boolean;
}

export interface OfficeSessionInput {
  resourceId: string;
  version: string;
  title: string;
  fileType: "docx" | "xlsx" | "pptx";
  mode: "view" | "edit";
  downloadUrl: string;
  saveCallbackUrl: string;
  permissions?: OfficePermissions;
}

export interface OfficeSession {
  id: string;
  productId: string;
  caller: OfficeCaller;
  resourceId: string;
  version: string;
  documentKey: string;
  mode: "view" | "edit";
  saveCallbackUrl: string;
  callbackEvents: OfficeEvent[];
}

export interface OfficeEvent {
  eventId: string;
  status: number;
  saveUrl: string | null;
  receivedAt: string;
}

export interface OfficeStore {
  productBinding(
    caller: OfficeCaller,
  ): Promise<{ productId: string; origins: string[] } | null>;
  insert(session: OfficeSession, productId: string): Promise<void>;
  read(id: string): Promise<OfficeSession | null>;
  append(id: string, event: OfficeEvent): Promise<void>;
}

// ============================================================================
// The host supplies transport; the domain never imports another service package.
// ============================================================================
export interface OfficeSaveDelivery {
  type: "office.document.save";
  id: string;
  sessionId: string;
  documentKey: string;
  resourceId: string;
  version: string;
  status: number;
  saveUrl: string | null;
  workspace_id: string;
  tenant_id: string;
  product: string;
  release_channel: OfficeCaller["releaseChannel"];
  occurred_at: number;
  forcesavetype: number | null;
  lastsave: number | null;
}

export interface OfficeSaveTransport {
  /** Resolve existing product webhook credentials; never mint an Office secret. */
  deliver(
    session: OfficeSession,
    event: OfficeSaveDelivery,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface OfficeOptions {
  enabled: boolean;
  documentServerOrigin: string;
  callbackBase: string;
  jwtSecret: string;
  trustedFileSources: string;
  saveTransport: OfficeSaveTransport;
  now?: () => number;
}

export class OfficeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
