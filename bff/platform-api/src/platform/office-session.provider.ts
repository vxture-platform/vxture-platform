/**
 * Office adapter wiring; disabled configuration does not request credentials.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category provider
 * @author AI-Generated
 * @date 2026-12-01
 */
import { VxConfigService } from "@vxture/core-config";
import {
  OfficeSessionRepository,
  OfficeSessionService,
} from "@vxture/service-office";
import type { Pool } from "pg";
import { officeSaveDelivery } from "./office-save-delivery";
export const officeSessionProvider = {
  provide: OfficeSessionService,
  inject: ["COMMERCE_PG_POOL", VxConfigService],
  useFactory: (pool: Pool, config: VxConfigService) =>
    new OfficeSessionService(new OfficeSessionRepository(pool), {
      enabled: config.platform.OFFICE_SESSION_ENABLED,
      documentServerOrigin: config.platform.OFFICE_DOCUMENT_SERVER_ORIGIN,
      callbackBase: config.platform.OFFICE_CALLBACK_BASE,
      jwtSecret: config.platform.OFFICE_JWT_SECRET,
      trustedFileSources: config.platform.OFFICE_TRUSTED_FILE_SOURCES,
      saveTransport: officeSaveDelivery(pool),
    }),
};
