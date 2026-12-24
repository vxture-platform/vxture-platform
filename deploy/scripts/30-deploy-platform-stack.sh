#!/usr/bin/env bash
# deploy/scripts/30-deploy-platform-stack.sh
# 常规启动或更新平台栈。
# @package  @vxture/repo
# @layer    Infrastructure
# @category deployment-script
# @author   AI-Generated
# @date     2026-06-07
#
# 运行：bash 30-deploy-platform-stack.sh
# 用途：docker compose pull + up -d；不执行数据库 migration 或 seed。
set -euo pipefail
umask 077

# Preview is an explicit read-only mode, never a loosely interpreted flag.
PREVIEW_ONLY=0
if [ "$#" -gt 0 ]; then
  if [ "$#" -ne 1 ] || [ "$1" != --preview ]; then
    echo 'Usage: 30-deploy-platform-stack.sh [--preview]' >&2
    exit 2
  fi
  PREVIEW_ONLY=1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMPOSE_FILE="$COMPOSE_DIR/compose.platform.yml"
RUNTIME_DIR="${RUNTIME_DIR:-/srv/vxture/runtime}"
# nginx 的 compose 落点（与 31 / 51 同一个路径）：auth-bff 重建后的 :8081 交接要重落它、重建 nginx。
NGINX_COMPOSE_SRC="$COMPOSE_DIR/compose.nginx.yml"
NGINX_COMPOSE_FILE="${NGINX_COMPOSE_FILE:-/srv/vxture/data/nginx/compose.yml}"

# 变量加载器已抽到 lib/compose-env.sh —— 这里原有的 read_compose_env 是它的出处，
# 现在由所有 compose 调用方共用，避免各脚本各拿一份、tailnet 变量漏喂。
. "$COMPOSE_DIR/scripts/lib/compose-env.sh"
. "$COMPOSE_DIR/scripts/lib/nginx-idp-port.sh"
. "$COMPOSE_DIR/scripts/lib/usage-rollup-runtime.sh"
load_compose_env
load_workbench_desktop_env
validate_workbench_desktop_runtime "$COMPOSE_DIR"

IMAGE_REGISTRY="$VX_IMAGE_REGISTRY"
IMAGE_NAMESPACE="$VX_IMAGE_NAMESPACE"
IMAGE_TAG="$VX_IMAGE_TAG"

# ── 前置检查 ─────────────────────────────────────────────────────────────────

check_file() {
  if [ ! -f "$1" ]; then
    echo "  [缺失] $1"
    MISSING=1
  else
    echo "  [OK]   $1"
  fi
}

echo "==> [1/4] 前置检查"
MISSING=0

echo "  compose 文件:"
check_file "$COMPOSE_FILE"

echo "  环境变量文件:"
check_file "$RUNTIME_DIR/.env"
check_file "$RUNTIME_DIR/.env.auth-bff"
check_file "$RUNTIME_DIR/.env.gateway-bff"
check_file "$RUNTIME_DIR/.env.website-bff"
check_file "$RUNTIME_DIR/.env.console-bff"
check_file "$RUNTIME_DIR/.env.admin-bff"
# opera 是后加的 RP —— 这一行此前漏了，于是 .env.opera-bff 缺失/缺键不拦截，
# 容器带着 zod 默认值(localhost 上游)静默起来，比"缺文件即失败"更糟。
check_file "$RUNTIME_DIR/.env.opera-bff"
# arche 与 opera 同一个病：后加的 RP，缺文件不拦。
check_file "$RUNTIME_DIR/.env.arche-bff"
check_file "$RUNTIME_DIR/.env.workbench"
check_file "$RUNTIME_DIR/.env.workbench-bff"
check_file "$RUNTIME_DIR/.env.platform-api"

echo "  密钥文件:"
check_file "$RUNTIME_DIR/secrets/tair-pw-default"
check_file "$RUNTIME_DIR/secrets/platform.env"
check_file "$RUNTIME_DIR/secrets/platform-mail.env"
# 下面四份 compose 都用短语法引用（缺了 [3/4] 的 `config` 也会停）；这里先拦，是为了在任何
# 容器被替换之前就说清缺的是什么。sms / identity / app 此前不在清单里——同一份清单住三处
# （这里、40-verify、51-alerts），lib/runtime-file-lists.test.sh 钉住 compose 引用的每一份都在。
check_file "$RUNTIME_DIR/secrets/platform-sms.env"
check_file "$RUNTIME_DIR/secrets/platform-identity.env"
check_file "$RUNTIME_DIR/secrets/platform-app.env"
# 内部面钥匙（IDP_INTERNAL_TOKEN，只进 auth/admin/arche/opera）。
check_file "$RUNTIME_DIR/secrets/platform-idp-internal.env"
check_file "$COMPOSE_DIR/guardrails/39-audit-env.mjs"

if [ "${MISSING:-0}" -eq 1 ]; then
  echo ""
  echo "错误：存在缺失文件，请先运行 13-prepare-runtime-env.sh 并补全真实 env 值后重试。"
  exit 1
fi

echo "  runtime env 审计:"
if ! command -v node >/dev/null 2>&1; then
  echo "  错误：env 审计依赖宿主机 node 运行 guardrails/39-audit-env.mjs。" >&2
  echo "  请先执行 deploy-manual-init/bootstrap/11-bootstrap-host.sh，或临时安装：sudo apt-get update && sudo apt-get install -y nodejs" >&2
  exit 1
fi
env VX_ENV_AUDIT_STRICT_RUNTIME=1 VX_WORKER_DIR="$COMPOSE_DIR" VX_RUNTIME_DIR="$RUNTIME_DIR" \
  node "$COMPOSE_DIR/guardrails/39-audit-env.mjs"

if [ "$PREVIEW_ONLY" = 0 ]; then
  echo "  Tailscale 状态:"
  tailscale status || echo "  !! Tailscale 未连接，外部业务 SSO / 内部调用链路可能不可用"
fi

# ── 镜像仓库访问 ─────────────────────────────────────────────────────────────

echo ""
echo "==> [2/4] 镜像仓库访问（$IMAGE_REGISTRY/$IMAGE_NAMESPACE:$IMAGE_TAG）"
if [ "$IMAGE_REGISTRY" = "ghcr.io" ]; then
  echo "  使用 GHCR。如需优先拉 Aliyun ACR，请在执行前设置 VX_IMAGE_REGISTRY / VX_IMAGE_NAMESPACE / VX_IMAGE_TAG。"
else
  echo "  使用 Aliyun ACR：$IMAGE_REGISTRY/$IMAGE_NAMESPACE"
fi
echo "  如 registry 需要认证，请先在服务器上完成人工认证；本脚本不读取或保存 registry credential。"

# ── 生成 content-digest pin 覆盖 ─────────────────────────────────────────────
# 根治「每次发版全量重建」（2026-09-01 事故 + 坐实，详见 lib/pin-image-digests.sh）：
# 14 个服务共用一个全局 ${VX_IMAGE_TAG}，未变更镜像的 B11 retag 把单 manifest 重包成
# 新 index → 顶层引用 digest 每版必变 → compose 认成「配置变了」→ 全 14 个重建，在
# 2C2G 上一次齐重建把机器压垮。这里把每个服务钉到它 **amd64 内容 digest**：内容没变
# → digest 不变 → compose 不重建；内容变了 → 只那个重建。fail-closed：任一镜像解析
# 不到 digest 即中止（此刻尚未拉取/替换，安全）。
cd "$COMPOSE_DIR"
echo ""
echo "==> [3/4] Resolve pinned service images"
. "$COMPOSE_DIR/scripts/lib/pin-image-digests.sh"
# An incomplete plan must never overwrite the last deployed pin file.
PLAN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vx-stack-plan.XXXXXXXX")"
finish_stack_plan() {
  local status=$?
  trap - EXIT
  if [ "$status" -eq 0 ]; then
    rm -rf -- "$PLAN_DIR"
  else
    # Raw Compose errors can contain secrets. Retain them privately, never in CI.
    echo "Deployment failed (exit $status). Private diagnostics retained in $PLAN_DIR; inspect on the host, do not upload raw logs." >&2
  fi
  exit "$status"
}
trap finish_stack_plan EXIT
PINNED_FILE="$PLAN_DIR/compose.pinned.yml"
usage_rollup_load --config-stderr "$PLAN_DIR/config.stderr" -f "$COMPOSE_FILE"
svc_images_json="$(docker compose "${VX_ROLLUP_STACK_ARGS[@]}" -f "$COMPOSE_FILE" config --format json 2> "$PLAN_DIR/config.stderr")" || {
  echo "错误：docker compose config 失败，无法生成 pin 覆盖。" >&2
  exit 1
}
{
  echo "# 自动生成（30-deploy-platform-stack.sh）——请勿手改、勿提交。"
  echo "# 把每个服务钉到 amd64 内容 digest，未变更服务因此不会被误重建。"
  echo "# 每次部署按当前 VX_IMAGE_TAG（=$VX_IMAGE_TAG）重新生成。"
  echo "services:"
} > "$PINNED_FILE"
service_images="$(printf '%s' "$svc_images_json" | node -e '
  let s = "";
  process.stdin.on("data", d => (s += d));
  process.stdin.on("end", () => {
    let c;
    try { c = JSON.parse(s); } catch { process.exit(1); }
    const entries = Object.entries(c.services || {});
    if (!entries.length || entries.some(([, v]) => !v || typeof v.image !== "string" || !v.image)) process.exit(1);
    for (const [k, v] of entries) process.stdout.write(k + "\t" + v.image + "\n");
  });')" || { echo 'Cannot read the complete service image plan.' >&2; exit 1; }
while IFS=$'\t' read -r svc image; do
  [ -n "$svc" ] || continue
  case "$image" in
    *@sha256:*) pinned="$image" ;;                    # 已是 digest，原样
    */*:*)
      pinned="$(pin_image_ref "$image")" || {
        echo "错误：服务 $svc（$image）解析 amd64 digest 失败，中止部署。" >&2
        exit 1
      }
      ;;
    *) pinned="$image" ;;                             # 无 tag/非仓库镜像，原样（不应出现）
  esac
  printf '  %s:\n    image: %s\n' "$svc" "$pinned" >> "$PINNED_FILE"
  echo "  -- $svc -> $pinned"
done <<< "$service_images"

# 此后所有 compose 调用都叠加 pin 覆盖：base 定义 + digest 钉死。
COMPOSE_FILES=("${VX_ROLLUP_STACK_ARGS[@]}" -f "$COMPOSE_FILE" -f "$PINNED_FILE")

# Compose sees configuration changes even when an image digest is unchanged.
# Capture both streams privately: progress is on stderr and failures may echo env.
echo '==> PREVIEW ONLY: planned container actions; nothing is being changed'
compose_help="$(docker compose --help 2>/dev/null)" || { echo 'Compose preview is unavailable.' >&2; exit 1; }
if [[ "$compose_help" != *--dry-run* ]]; then
  echo 'Compose must support --dry-run before deployment can continue.' >&2
  exit 1
fi
preview_status=0
docker compose --dry-run --ansi never "${COMPOSE_FILES[@]}" up -d --no-deps --remove-orphans > "$PLAN_DIR/preview.log" 2>&1 || preview_status=$?
if [ "$preview_status" -ne 0 ]; then
  echo 'Compose preview failed; no container actions were executed.' >&2
  exit "$preview_status"
fi
# Show action lines only, never full rendered configurations or error details.
node -e '
  const fs = require("node:fs");
  let count = 0;
  for (const line of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/)) {
    const action = line.match(/(?:^|\s)(Container|Network|Volume|Image)\s+(\S+)\s+(Running|Waiting|Healthy|Unhealthy|Recreate|Recreated|Create|Created|Starting|Started|Stopping|Stopped|Removing|Removed|Pulling|Pulled|Building|Built|Skipped|Error)(?:\s|$)/);
    if (action) { count++; console.log("[preview] " + action.slice(1).join(" ")); }
  }
  if (!count) process.exit(1);
' "$PLAN_DIR/preview.log" || { echo 'Compose preview returned no recognizable resource actions.' >&2; exit 1; }
if [ "$PREVIEW_ONLY" = 1 ]; then
  echo 'Preview complete. No images pulled, containers changed or release markers written.'
  exit 0
fi
usage_rollup_preflight
cp "$PINNED_FILE" "$COMPOSE_DIR/compose.pinned.yml"
PINNED_FILE="$COMPOSE_DIR/compose.pinned.yml"
COMPOSE_FILES=("${VX_ROLLUP_STACK_ARGS[@]}" -f "$COMPOSE_FILE" -f "$PINNED_FILE")

# ── 拉取 + 替换（逐服务，2C2G 省内存）─────────────────────────────────────────
# worker-01 = 2C2G。整栈一次性 `pull`（并行解压）+ `up -d`（尤其容器改名会全量重建）
# 会把内存打爆、拖垮 tailnet（2026-07-15 事故）。改为**逐服务**：一次拉一个、起一个，
# 停旧起新内存 1:1，全程稳。配合上面的 content-digest pin，未变更服务的 image 引用不变
# → compose 直接跳过，真正做到「只有受影响的服务重建」。
echo ""
echo "==> [4/4] 逐服务拉取并替换（memory-safe）"
# VX_IMAGE_* 与 VX_WORKER0x_TAILNET_IP 已由 load_compose_env 导出，此处不再重复。
#
# **顺序钉死**（2026-10-04，内部面口令拆分）：`config --services` 的顺序**不是 YAML 顺序、
# 每次都不同**（本机 Compose v5.5.1 连跑三次三种序）。auth-bff 与 admin/arche/opera-bff 之间
# 有一把共享钥匙（IDP_INTERNAL_TOKEN）：换钥匙那一版里，先换谁都会让另一头 401，窗口 =
# 这四个里第一个被重建到最后一个被重建之间——按随机序最坏就是整次部署。把它们排到最前、
# 相邻重建，窗口就压成四次串行重建。`--no-deps` 本就不看依赖，重排对 compose 无副作用。
# 纯函数在 lib/service-order.sh，有 lib/service-order.test.sh 钉三种乱序。
. "$COMPOSE_DIR/scripts/lib/service-order.sh"
configured_services="$(docker compose "${COMPOSE_FILES[@]}" config --services)"
SERVICES="$(order_services_internal_face_first "$configured_services")"
# When enabled, the API must relinquish the timer before the worker starts.
if [[ "$VX_ROLLUP_MODE" == worker ]]; then
  grep -Fxq usage-rollup-worker <<<"$SERVICES"
  SERVICES="$(grep -vx usage-rollup-worker <<<"$SERVICES")"$'\n'usage-rollup-worker
fi
for svc in $SERVICES; do
  if [[ "$svc" == platform-api && "$VX_ROLLUP_MODE" == api ]]; then
    usage_rollup_stop -f "$COMPOSE_FILE"
  elif [[ "$svc" == usage-rollup-worker ]]; then
    handoff_deadline=$(( $(date +%s) + ${VX_READINESS_TIMEOUT:-90} ))
    until usage_rollup_api_ready "${COMPOSE_FILES[@]}"; do
      if (( $(date +%s) >= handoff_deadline )); then
        echo "Platform API has not released usage rollup scheduling." >&2
        exit 1
      fi
      sleep 3
    done
  fi
  echo "  -- $svc: pull"
  docker compose "${COMPOSE_FILES[@]}" pull "$svc" 2>&1 | grep -iE "Pulled|already|error|warn" | tail -1 || true
  echo "  -- $svc: up -d"
  docker compose "${COMPOSE_FILES[@]}" up -d --no-deps "$svc"
  # **tailnet :8081 交接**（E1 PR D）：auth-bff 的新 compose 不再发布宿主口，旧容器一停 :8081 就空出来；
  # 产品的换票口此刻无人服务，所以必须**紧跟在这里**（不等整栈收尾、不等 40-verify）让 nginx 把它接上：
  # 落终态 compose.yml → `compose up -d` 重建 nginx（一次，80/443/8080 同时闪断数秒）→ 断言发布者恰是
  # vxture-nginx。往后每次 deploy 这一步判到「nginx 已占」→ up -d 无变化。auth-bff 重建后仍占着 :8081
  # （主机上的 compose.platform.yml 过旧）或别的东西占着 → 退出 1 中止部署，一个 compose 动作都不做——
  # 此刻去重建 nginx 等于把全站打下线。20-sync 在它之前已按现场落过一次 compose（见其注释）。
  # 机制与离线证明：lib/nginx-idp-port.sh、lib/nginx-idp-port.test.sh（两种主机现场 + 失败控制组）。
  if [ "$svc" = "auth-bff" ]; then
    echo "  -- auth-bff: tailnet :${IDP_ALIAS_PORT} 交接给 nginx"
    idp_alias_handover "$NGINX_COMPOSE_SRC" "$NGINX_COMPOSE_FILE"
  fi
done
# 收尾：移除改名/退役后的孤儿容器（已在跑的服务不重建）。
docker compose "${COMPOSE_FILES[@]}" up -d --remove-orphans

# ── 等待就绪 ──────────────────────────────────────────────────────────────────

# 部署只负责"拉起并等待就绪"。完整健康/契约验证交给 40-verify-platform-runtime.sh，
# 基线/证书/防火墙等常态漂移巡检交给 platform-alerts 定时 workflow（51），均不在此重复。
# 变量在 load_compose_env 中已 export，无需重复。

echo ""
echo "==> 等待容器就绪（最多 ${VX_READINESS_TIMEOUT:-90}s）"
deadline=$(( $(date +%s) + ${VX_READINESS_TIMEOUT:-90} ))
while :; do
  # state 非 running，或 health 仍为 starting/unhealthy 的容器视为未就绪；无 healthcheck 的 running 容器视为就绪。
  pending="$(docker compose "${COMPOSE_FILES[@]}" ps --format '{{.Name}} {{.State}} {{.Health}}' \
    | awk '$2 != "running" || $3 == "starting" || $3 == "unhealthy" { print $1 "(" $2 "/" $3 ")" }')"
  if [ -z "$pending" ] && usage_rollup_verify "${COMPOSE_FILES[@]}"; then
    echo "  所有容器就绪。"
    break
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "  !! 超时仍未就绪：${pending:-usage rollup scheduler or heartbeat}" >&2
    docker compose "${COMPOSE_FILES[@]}" ps
    exit 1
  fi
  sleep 3
done

echo ""
docker compose "${COMPOSE_FILES[@]}" ps --format "table {{.Name}}\t{{.Status}}"
echo ""
# 发布 tag 落 marker 供追溯：docker ps 现在显示 @sha256 而非 tag，核验「部署落没落」
# 改看内容 digest / health version，这里额外记下本次发布号。
printf '%s\n' "$VX_IMAGE_TAG" > "$RUNTIME_DIR/.last-deploy-tag" 2>/dev/null || true
echo "平台栈已启动。下一步：bash scripts/40-verify-platform-runtime.sh"
