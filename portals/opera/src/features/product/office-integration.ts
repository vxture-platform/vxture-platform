/**
 * Office enrollment contracts consumed exclusively through the management API.
 * @package @vxture/opera
 * @layer Presentation
 * @category model
 * @author AI-Generated
 * @date 2026-12-06
 */
export interface OfficeEnrollment {
  enabled: boolean;
  downloadDomain: string;
  revision: string;
  registeredDomain?: string;
}
/**
 * @param value - The loaded generation with the operator's draft fields.
 * @returns Only writable fields and the original optimistic concurrency value.
 */
export function officeEnrollmentInput(value: OfficeEnrollment) {
  return {
    enabled: value.enabled,
    downloadDomain: value.downloadDomain.trim(),
    revision: value.revision,
  };
}
