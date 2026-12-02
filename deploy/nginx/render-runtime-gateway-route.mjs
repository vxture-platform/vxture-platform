/**
 * Render only the explicitly enabled native turn ingress.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category deployment
 * @author AI-Generated
 * @date 2026-12-02
 */
import { pathToFileURL } from "node:url";

/**
 * @param options Explicit deployment mode, registered port and desktop state.
 * @returns A server-context Nginx fragment without credentials or numeric defaults.
 * @throws {Error} If deployment inputs are missing or unsafe.
 */
export function renderRuntimeGatewayRoute({ mode, port, desktopEnabled }) {
  if (mode === "disable") return "# Runtime gateway ingress disabled.\n";
  if (mode !== "enable" || desktopEnabled !== "1")
    throw new Error(
      "Runtime ingress requires explicit enable and desktop ingress",
    );
  if (
    typeof port !== "string" ||
    !/^[1-9][0-9]{0,4}$/.test(port) ||
    Number(port) > 65535
  )
    throw new Error("An explicitly registered gateway port is required");
  return `# Explicit native ingress; no browser cookies or broad gateway proxy.
location = /gateway/v1/turn {
    if ($request_method != POST) { return 405; }
    set $runtime_gateway_upstream vx-runtime-gateway:${port};
    client_max_body_size 1m;
    access_log off;
    limit_req zone=ruyin_auth burst=20 nodelay;
    limit_req_status 429;
    proxy_pass http://$runtime_gateway_upstream;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Cookie '';
    proxy_set_header Connection '';
    proxy_cache off;
    proxy_connect_timeout 5s;
    proxy_read_timeout 95s;
}
`;
}

// ============================================================================
// CLI only writes its result to stdout; the installer owns atomic publication.
// ============================================================================
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv.length !== 5)
      throw new Error("Expected mode, port, desktop state");
    process.stdout.write(
      renderRuntimeGatewayRoute({
        mode: process.argv[2],
        port: process.argv[3],
        desktopEnabled: process.argv[4],
      }),
    );
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Invalid runtime ingress",
    );
    process.exitCode = 1;
  }
}
