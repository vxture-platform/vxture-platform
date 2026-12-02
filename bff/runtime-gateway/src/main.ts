/**
 * Runtime gateway listener requires an explicitly assigned port; no deployment.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category bootstrap
 * @author AI-Generated
 * @date 2026-12-01
 */
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { VxConfigService } from "@vxture/core-config";
import { AppModule } from "./app.module";
async function main() {
  if (!process.env.PORT && process.env.BOOT_SMOKE !== "1")
    throw new Error("An explicitly assigned gateway PORT is required");
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ["error", "warn"],
    bodyParser: false,
  });
  app.useBodyParser("json", { limit: "1mb" });
  app.enableShutdownHooks();
  const config = app.get(VxConfigService);
  if (process.env.BOOT_SMOKE === "1") {
    await app.init();
    await app.close();
    return;
  }
  const host = process.env.RUNTIME_GATEWAY_BIND_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "0.0.0.0")
    throw new Error("Invalid runtime gateway bind host");
  await app.listen(config.app.PORT, host);
}
void main();
