/**
 * Product-owned Office session contracts and persistence boundary.
 * @package @vxture/service-office
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-12-01
 */
export interface OfficeCaller {
  userId: string;
  tenantId: string;
  workspaceId: string;
  productCode: string;
  clientId: string;
  releaseChannel: "stable" | "beta" | "canary";
}
export interface OfficeSessionInput {
  resourceId: string;
  version: string;
  title: string;
  fileType: "docx" | "xlsx" | "pptx";
  mode: "view" | "edit";
  downloadUrl: string;
  aclRevision: string;
}
export interface OfficeSession {
  id: string;
  caller: OfficeCaller;
  resourceId: string;
  version: string;
  documentKey: string;
  expiresAt: string;
  editDeadline: string;
  leaseExpiresAt: string;
  profileRevision: string;
  mode: "view" | "edit";
  aclRevision: string;
  callbackEvents: OfficeEvent[];
}
export interface OfficeEvent {
  eventId: string;
  status: number;
  saveUrl: string | null;
  receivedAt: string;
}
export interface OfficeStore {
  authority(
    caller: OfficeCaller,
  ): Promise<{ productId: string; domain: string; revision: string } | null>;
  insert(session: OfficeSession, productId: string): Promise<void>;
  read(id: string): Promise<OfficeSession | null>;
  append(id: string, event: OfficeEvent): Promise<void>;
  renew(id: string, leaseExpiresAt: string): Promise<boolean>;
}
export interface OfficeOptions {
  enabled: boolean;
  documentServerOrigin: string;
  callbackBase: string;
  jwtSecret: string;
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
