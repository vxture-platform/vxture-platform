#!/usr/bin/env bash
# deploy/scripts/20-sync-nginx-config.sh
# 将部署包 nginx/ 配置同步到 /srv/vxture/data/nginx/conf/
# @package  @vxture/repo
# @layer    Infrastructure
# @category deployment-script
# @author   AI-Generated
# @date     2026-06-02
#
# 运行：sudo bash 20-sync-nginx-config.sh
# 幂等：重复运行安全；Nginx 容器运行中时会执行 nginx -t + reload
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# 统一变量入口：compose 里的 ${VX_*} 在调用方进程环境求值，tailnet 地址既不能
# 空默认（会绑定全网卡）也不能缺值即炸（排障脚本正是最需要能跑的时候）。
. "$COMPOSE_DIR/scripts/lib/compose-env.sh"
. "$COMPOSE_DIR/scripts/lib/env-values.sh"
. "$COMPOSE_DIR/scripts/lib/site-takeover.sh"
. "$COMPOSE_DIR/scripts/lib/nginx-idp-port.sh"
load_compose_env
load_workbench_desktop_env
validate_workbench_desktop_runtime "$COMPOSE_DIR"
SRC="$COMPOSE_DIR/nginx"
COMPOSE_SRC="$COMPOSE_DIR/compose.nginx.yml"
DST="${NGINX_CONFIG_DIR:-/srv/vxture/data/nginx/conf}"
COMPOSE_DST=/srv/vxture/data/nginx/compose.yml

if [ ! -f "$SRC/nginx.conf" ]; then
  echo "错误：找不到 $SRC/nginx.conf，请确认部署包包含 nginx 配置（当前: $COMPOSE_DIR）"
  exit 1
fi
if [ ! -f "$COMPOSE_SRC" ]; then
  echo "错误：找不到 $COMPOSE_SRC，请确认部署包包含 compose.nginx.yml（当前: $COMPOSE_DIR）"
  exit 1
fi

echo "==> 同步 Nginx 配置：$SRC → $DST"
mkdir -p "$DST/conf.d" "$DST/sites-enabled" "$DST/snippets"
mkdir -p /srv/vxture/data/nginx/html
mkdir -p /srv/vxture/data/nginx/logs/nginx
mkdir -p /srv/vxture/data/nginx/ssl/live/vxture.com

# tailnet 地址不入公开仓：仓内配置写 ${VX_WORKER0x_TAILNET_IP} 占位，同步时渲染。
# envsubst 给了**显式变量列表**，所以 nginx 自己的 $host / $request_uri /
# $proxy_add_x_forwarded_for 等一概不受影响——与下方 admin / opera vhost 模板同一手法。
if [ -z "${VX_WORKER01_TAILNET_IP:-}" ] || [ -z "${VX_WORKER02_TAILNET_IP:-}" ]; then
  echo "错误：缺少 VX_WORKER01_TAILNET_IP / VX_WORKER02_TAILNET_IP，无法渲染 nginx 配置。" >&2
  echo "      请在 ${COMPOSE_ENV_RUNTIME_DIR:-/srv/vxture/runtime}/.env 中设置这两个键。" >&2
  echo "      （不允许留空：proxy_pass 会指向空主机，nginx -t 必然失败。）" >&2
  exit 1
fi

render_nginx() {
  local src="$1" dst="$2" temporary
  # Replace a directory entry rather than truncating a root-owned live file.
  # Failed rendering must leave the previous bytes and permissions intact.
  if [ -L "$dst" ] || { [ -e "$dst" ] && [ ! -f "$dst" ]; }; then
    echo 'Refusing a linked or non-regular Nginx destination.' >&2
    return 1
  fi
  temporary="$(mktemp "${dst}.tmp.XXXXXXXX")" || return 1
  if ! envsubst '${VX_WORKER01_TAILNET_IP} ${VX_WORKER02_TAILNET_IP}' < "$src" > "$temporary"; then
    rm -f -- "$temporary"
    return 1
  fi
  if ! { if [ -e "$dst" ]; then chmod --reference="$dst" "$temporary"; else chmod 644 "$temporary"; fi; } ||
     ! mv -f -- "$temporary" "$dst"; then
    rm -f -- "$temporary"
    return 1
  fi
  echo "  渲染 $(basename "$src") → $dst"
}

ruyin_template="$SRC/templates/ruyin-api.vhost.template"
if [ "$WORKBENCH_DESKTOP_ENABLED" = 1 ] && [ ! -f "$ruyin_template" ]; then
  echo 'Enabled desktop access requires its controlled ingress template.' >&2; exit 1
fi

# Preserve the reviewed ingress on normal syncs; activation is never implicit.
runtime_ingress_mode="$(read_compose_env RUNTIME_GATEWAY_INGRESS_MODE preserve)"
runtime_ingress_port="$(read_compose_env RUNTIME_GATEWAY_PORT '')"
case "$runtime_ingress_mode" in
  preserve|disable) ;;
  enable)
    [[ "$WORKBENCH_DESKTOP_ENABLED" = 1 && "$runtime_ingress_port" =~ ^[1-9][0-9]{0,4}$ ]] &&
      (( 10#$runtime_ingress_port <= 65535 )) || {
        echo 'Runtime ingress requires desktop enablement and an explicitly registered port.' >&2
        exit 1
      };;
  *) echo 'Invalid RUNTIME_GATEWAY_INGRESS_MODE.' >&2; exit 1;;
esac

# Read the same non-secret host list as the targeted OIDC seed without sourcing credentials.
customer_portal_env="${CUSTOMER_PORTAL_ENV_FILE:-$COMPOSE_ENV_RUNTIME_DIR/.env.tenant-bff}"
customer_portal_template="$SRC/templates/customer-portal.vhost.template"
customer_portal_hosts=()
# An installed portal must never disappear because its runtime file was omitted.
customer_portal_installed=0
if compgen -G "$DST/sites-enabled/customer-portal-*.conf" >/dev/null ||
   [ -e "$COMPOSE_ENV_RUNTIME_DIR/customer-portal-releases/current" ]; then
  customer_portal_installed=1
fi
if [ ! -f "$customer_portal_env" ] &&
   { [ "$customer_portal_installed" = 1 ] || [ -n "${CUSTOMER_PORTAL_ENV_FILE:-}" ]; }; then
  echo 'Customer portal runtime env is missing; refusing to replace Nginx configuration.' >&2
  exit 1
fi
if [ -f "$customer_portal_env" ]; then
  customer_portal_host_list="$(env_value "$customer_portal_env" CUSTOMER_PORTAL_HOSTS)"
  if [ -z "$customer_portal_host_list" ] && [ "$customer_portal_installed" = 1 ]; then
    echo 'Installed customer portal requires non-empty CUSTOMER_PORTAL_HOSTS; refusing to remove its routes.' >&2
    exit 1
  fi
  if [ -n "$customer_portal_host_list" ]; then
    customer_portal_label='(a|[a-z][a-z0-9]{2,7})'
    customer_portal_host="${customer_portal_label}\.ruyin\.work"
    if [[ ! "$customer_portal_host_list" =~ ^${customer_portal_host}(,${customer_portal_host})*$ ]] ||
       [ ! -f "$customer_portal_template" ]; then
      echo "Invalid CUSTOMER_PORTAL_HOSTS or missing customer portal vhost template." >&2
      exit 1
    fi
    IFS=, read -r -a customer_portal_hosts <<< "$customer_portal_host_list"
    declare -A customer_portal_seen=()
    for host in "${customer_portal_hosts[@]}"; do
      customer_portal_prefix="${host%%.*}"
      customer_portal_reserved='www|ruyin|vxture|official|platform|system|root|admin|admins|console|opera|arche|portal|workbench|account|accounts|auth|oauth|oidc|sso|saml|login|logout|signin|signup|register|password|passwd|reset|verify|identity|session|token|tokens|callback|consent|api|apis|gateway|backend|frontend|internal|private|public|service|services|server|servers|proxy|edge|origin|cdn|static|assets|images|img|files|upload|uploads|download|storage|media|content|data|database|postgres|mysql|redis|cache|backup|backups|logs|audit|metrics|monitor|health|healthz|status|trace|tracing|dev|develop|test|testing|qa|uat|stage|staging|beta|alpha|canary|preview|prod|live|demo|sandbox|debug|local|intranet|docker|registry|git|gitlab|ci|cd|mail|email|webmail|smtp|imap|pop|pop3|mx|dns|ns|ns1|ns2|ftp|sftp|ssh|vpn|wpad|autoconf|autodiscover|support|help|helpdesk|contact|abuse|noc|security|trust|privacy|legal|terms|policy|policies|cert|acme|ssl|tls|billing|payment|payments|pay|invoice|invoices|order|orders|checkout|wallet|finance|license|pricing|sales|partner|partners|customer|tenant|tenants|user|users|member|members|staff|employee|operator|owner|manager|super|adminapi|sysadmin|atlas|runos|arda|karda|umbra|vxtpl|varda|ontos|terra|raven|anlan|forge|xuanzhen|nocus|runa|app|apps|web|www1|www2|mobile|desktop|client|docs|doc|wiki|blog|news|about|home|index|search'
      customer_portal_reserved_family='^(www|api|admin|auth|login|sso|oidc|oauth|mail|smtp|imap|pop|ns|dns|cdn|static|status|dev|test|stage|staging|prod|beta|canary|system|ruyin|vxture)[0-9]*$'
      if [[ "$customer_portal_prefix" =~ ^(${customer_portal_reserved})$ ]] ||
         [[ "$customer_portal_prefix" =~ $customer_portal_reserved_family ]]; then
        echo "Reserved customer portal host: $host" >&2
        exit 1
      fi
      if [ -n "${customer_portal_seen[$host]:-}" ]; then
        echo "Duplicate customer portal host: $host" >&2
        exit 1
      fi
      customer_portal_seen[$host]=1
    done
  fi
fi

# compose 不再是裸 cp：仓内 compose.nginx.yml 是**终态**（nginx 发布 tailnet :8081 作 IdP 换票
# 别名）。在一台 auth-bff 还直接发布 :8081 的主机上原样落下，31 紧接着的 `compose up -d` 会重建
# nginx 去绑一个还被占着的口——compose 先停旧再起新，新的起不来，**全站 80/443 一起下线**。
# 所以这里按现场决定带不带那一行：没人占 / nginx 已占 → 终态；auth-bff 占着 → 去掉那一行、
# 交接延后到 30-deploy 在 auth-bff 重建之后立刻做；别人占着 → 报错停（不是跳过）。
# 放在**任何配置文件落盘之前**：它是本脚本唯一会「拒绝」的判定，拒绝时下面的 sites-enabled
# 先清后渲还没开始，运行中的 nginx 与它的配置目录都原样不动。
# 判据与证明：lib/nginx-idp-port.sh、lib/nginx-idp-port.test.sh。
echo "==> 落 nginx compose（按 :8081 现场决定 IdP 别名发布）"
idp_alias_sync "$COMPOSE_SRC" "$COMPOSE_DST"

render_nginx "$SRC/nginx.conf" "$DST/nginx.conf"
if [ "$runtime_ingress_mode" != preserve ]; then
  runtime_fragment="$DST/conf.d/runtime-gateway-route.active.inc"
  if ! docker run --rm --network none --read-only \
      -v "$SRC:/edge:ro" node:24-alpine \
      node /edge/render-runtime-gateway-route.mjs \
      "$runtime_ingress_mode" "$runtime_ingress_port" "$WORKBENCH_DESKTOP_ENABLED" \
      > "$runtime_fragment.tmp"; then
    rm -f -- "$runtime_fragment.tmp"
    exit 1
  fi
  mv "$runtime_fragment.tmp" "$runtime_fragment"
fi
for f in "$SRC/conf.d/"*.conf;        do render_nginx "$f" "$DST/conf.d/$(basename "$f")"; done
for f in "$SRC/snippets/"*.conf;      do render_nginx "$f" "$DST/snippets/$(basename "$f")"; done
# 先清后渲：sites-enabled 的每一份都由本脚本产出（仓内 conf + 下方 admin/opera
# 模板），"只拷不删"会让改名/退役的旧文件永远活着——2026-08-18 实查线上就躺着
# 一份前模板时代的 admin 域名 vhost 残留（文件名即真实域名，按 product_250 §2
# 此处以 y.vxture.com 占位指代），与渲出的 admin.conf 同名 server_name 冲突，
# 且把 /varda/ 指向 3080（如今是 accounts 的 UI 口）。宁可整目录重建。
# 失败安全：脚本 set -e，渲染中途失败则不会走到下方 reload，运行中的 nginx
# 不受影响；下次成功运行即完整重建。
# Legacy stable retirement is opt-in. Preserve prior source content until its
# independently reviewed canonical-domain acceptance has been authorized.
legacy_hold="$(mktemp -d)"
if [ "${PRODUCT_EDGE_RETIRE_LEGACY:-0}" != 1 ]; then
  for name in arda karda; do
    if [ ! -f "$DST/sites-enabled/$name.vxture.com.conf" ]; then
      echo "Refusing implicit legacy hostname retirement; use the reviewed edge workflow." >&2
      rmdir "$legacy_hold"
      exit 1
    fi
    cp -a "$DST/sites-enabled/$name.vxture.com.conf" "$legacy_hold/$name.conf"
  done
fi
rm -f "$DST/sites-enabled/"*.conf
for f in "$SRC/sites-enabled/"*.conf; do render_nginx "$f" "$DST/sites-enabled/$(basename "$f")"; done
if [ "${PRODUCT_EDGE_RETIRE_LEGACY:-0}" != 1 ]; then
  for name in arda karda; do
    cp -a "$legacy_hold/$name.conf" "$DST/sites-enabled/$name.vxture.com.conf"
  done
fi
rm -f "$legacy_hold/arda.conf" "$legacy_hold/karda.conf"
rmdir "$legacy_hold"

# （compose.nginx.yml 已在上方、任何文件落盘之前按现场落为 $COMPOSE_DST。）

# ── 模板渲染：admin vhost（2026-07-28 加固决策追加，与 opera 同一性质）──────
# 真实域名不入仓：从主机 runtime env 的 ADMIN_BASE_URL 取主机名渲染模板。
# admin 是既有长期生产服务，渲染为必选步骤 —— env 缺失或仍是占位符即报错退出，
# 不像 opera（尚未上产，可选跳过）；一旦这一步被静默跳过，admin 的公网路由
# 在下次同步时就会消失。
ADMIN_ENV_FILE="${ADMIN_ENV_FILE:-/srv/vxture/runtime/.env.admin-bff}"
ADMIN_TEMPLATE="$SRC/templates/admin.vhost.template"
if [ ! -f "$ADMIN_TEMPLATE" ]; then
  echo "错误：找不到 $ADMIN_TEMPLATE" >&2
  exit 1
fi
admin_base="$(grep -E '^ADMIN_BASE_URL=' "$ADMIN_ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true)"
admin_host="${admin_base#https://}"; admin_host="${admin_host#http://}"; admin_host="${admin_host%%/*}"
if [ -z "$admin_host" ] || [ "$admin_host" = "y.vxture.com" ]; then
  echo "错误：未在 $ADMIN_ENV_FILE 找到有效 ADMIN_BASE_URL（admin 是生产必选服务，不可跳过）" >&2
  exit 1
fi
VX_ADMIN_HOST="$admin_host" envsubst '${VX_ADMIN_HOST} ${VX_WORKER01_TAILNET_IP} ${VX_WORKER02_TAILNET_IP}' \
  <"$ADMIN_TEMPLATE" >"$DST/sites-enabled/admin.conf"
echo "==> 已渲染 admin vhost → $DST/sites-enabled/admin.conf"

# ── 模板渲染：能力控制台 vhost（product_250 批C）─────────────────────────────
# 真实域名不入仓（加固决策）：从主机 runtime env 的 OPERA_BASE_URL 取
# 主机名渲染模板。envsubst 只替换 ${VX_OPERA_HOST}，nginx 自身变量不受影响。
# env 缺失时跳过（该 vhost 未启用），不影响其余站点同步。
OPERA_ENV_FILE="${OPERA_ENV_FILE:-/srv/vxture/runtime/.env.opera-bff}"
OPERA_TEMPLATE="$SRC/templates/opera.vhost.template"
if [ -f "$OPERA_TEMPLATE" ]; then
  op_base="$(grep -E '^OPERA_BASE_URL=' "$OPERA_ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true)"
  op_host="${op_base#https://}"; op_host="${op_host#http://}"; op_host="${op_host%%/*}"
  if [ -n "$op_host" ] && [ "$op_host" != "x.vxture.com" ]; then
    VX_OPERA_HOST="$op_host" envsubst '${VX_OPERA_HOST} ${VX_WORKER01_TAILNET_IP} ${VX_WORKER02_TAILNET_IP}' \
      <"$OPERA_TEMPLATE" >"$DST/sites-enabled/opera.conf"
    echo "==> 已渲染能力控制台 vhost → $DST/sites-enabled/opera.conf"
  else
    rm -f "$DST/sites-enabled/opera.conf"
    echo "  提示：未在 $OPERA_ENV_FILE 找到有效 OPERA_BASE_URL，跳过能力控制台 vhost"
  fi
fi

# ── 模板渲染：平台治理平面 vhost（Arche）────────────────────────────────────
# 真实域名不入仓（加固决策）：从主机 runtime env 的 ARCHE_BASE_URL 取主机名渲染。
# env 缺失或仍是占位符时跳过（该 vhost 未启用），不影响其余站点同步。
ARCHE_ENV_FILE="${ARCHE_ENV_FILE:-/srv/vxture/runtime/.env.arche-bff}"
ARCHE_TEMPLATE="$SRC/templates/arche.vhost.template"
if [ -f "$ARCHE_TEMPLATE" ]; then
  ar_base="$(grep -E '^ARCHE_BASE_URL=' "$ARCHE_ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true)"
  ar_host="${ar_base#https://}"; ar_host="${ar_host#http://}"; ar_host="${ar_host%%/*}"
  if [ -n "$ar_host" ] && [ "$ar_host" != "g.vxture.com" ]; then
    VX_ARCHE_HOST="$ar_host" envsubst '${VX_ARCHE_HOST} ${VX_WORKER01_TAILNET_IP} ${VX_WORKER02_TAILNET_IP}' \
      <"$ARCHE_TEMPLATE" >"$DST/sites-enabled/arche.conf"
    echo "==> 已渲染平台治理平面 vhost → $DST/sites-enabled/arche.conf"
  else
    rm -f "$DST/sites-enabled/arche.conf"
    echo "  提示：未在 $ARCHE_ENV_FILE 找到有效 ARCHE_BASE_URL，跳过平台治理平面 vhost"
  fi
fi

# ── 模板渲染：L3 智能体通配兜底 vhost + 路由表（owner 2026-09-10）────────────
# 此前每接一个智能体都要手写一份 vhost 进仓再发版。智能体持续上线，这条路每次都走
# 一遍。现在改成：一份 `*.vxture.com` 兜底 + 一张从**产品登记**生成的 map，运营者在
# opera 填「边缘上游」即可，仓里一个字不用改。
#
# 精确 server_name 的 vhost（arda/atlas/karda/runos/vxtpl 与平台自己那几个面）按
# nginx 的匹配优先级照旧压过通配，**一个都不用迁**。
#
# 顺序要紧：路由表必须在下面 `nginx -t` **之前**产出——snippets/agent-upstream.conf
# 里的 map include 了它，文件不存在则 nginx -t 直接失败。
# 产物落 conf.d/:那是**唯一**既被挂载、又被镜像自带 nginx.conf include 的目录
# (compose 只挂 conf.d / sites-enabled / html / ssl / logs;snippets 与仓里那份
# nginx.conf 都不生效)。扩展名用 .map 而非 .conf——stock 的 include 是 `*.conf`,
# 否则这份数据行会被当成一个独立配置文件在 http{} 里解析。
# 注意:本脚本对 sites-enabled 是「先清后渲」,对 conf.d 不清,所以这份生成物能留存。
AGENT_MAP="$DST/conf.d/agents-upstream.map"
AGENT_RENDERER="$SRC/render-agent-map.mjs"
# 库连接从哪来。**`/srv/vxture/runtime/.env.db` 是不存在的**——那是我 2026-09-10
# 第一版凭空写的路径,结果 v0.26.132 的 deploy 日志里只留下一句「不存在,跳过」,
# 渲染器一次都没跑,map 永远为空、没有任何智能体被路由,而部署照样绿。
#
# 真实位置见 29-seed-platform-ddl.sh:secrets/ 下面那两份。
# 这里**优先 platform.env**(platform_svc,最小权限)——本脚本只做一次 SELECT,
# 不需要 owner 连接;owner 那份只作兜底。
DB_ENV="${DB_ENV:-}"
if [ -z "$DB_ENV" ]; then
  for cand in "$COMPOSE_ENV_RUNTIME_DIR/secrets/platform.env"               "/srv/vxture/runtime/secrets/platform.env"               "$COMPOSE_ENV_RUNTIME_DIR/secrets/rds-owner.env"               "/srv/vxture/runtime/secrets/rds-owner.env"; do
    [ -n "$cand" ] && [ -f "$cand" ] && { DB_ENV="$cand"; break; }
  done
fi
if [ -f "$AGENT_RENDERER" ]; then
  echo "==> 渲染智能体边缘路由表（从产品登记）"
  # 与 seed 同一手法：宿主上没有 node，借一次性 node 容器跑，pg 装在共享缓存里。
  # 渲染器自己保证「无论如何都产出这个文件」并且失败不中断（读不到库时保留上一版），
  # 所以这里 `|| true` 只兜住容器本身起不来的情况，不吞它的业务判断。
  DB_TOOL_CACHE_DIR="${DB_TOOL_CACHE_DIR:-/srv/vxture/data/db-tool-cache}"
  mkdir -p "$DB_TOOL_CACHE_DIR"
  if [ -f "$DB_ENV" ]; then
    docker run --rm \
      --network vxture-prod \
      --env-file "$DB_ENV" \
      -v "$SRC:/edge:ro" \
      -v "$DST/conf.d:/out" \
      -v "$DB_TOOL_CACHE_DIR:/tmp/vxture-db" \
      node:24-alpine \
      sh -lc '
        set -e
        if [ ! -d /tmp/vxture-db/node_modules/pg ]; then
          npm install --prefix /tmp/vxture-db pg@8.20.0 >/dev/null 2>&1 || true
        fi
        export NODE_PATH="/tmp/vxture-db/node_modules"
        node /edge/render-agent-map.mjs /out/agents-upstream.map
      ' || true
  else
    echo "  ⚠ 找不到库连接文件（secrets/platform.env 或 secrets/rds-owner.env），跳过路由表渲染。"
    echo "    后果：已在 opera 登记「边缘上游」的智能体**不会被路由**（其子域返 444）。"
    echo "    既有产品各自的精确 vhost 不受影响。"
  fi
  # 兜底：无论上面走哪条分支，include 的文件必须存在，否则 nginx -t 必失败。
  if [ ! -f "$AGENT_MAP" ]; then
    echo "# 未渲染（见上方提示），空表占位" > "$AGENT_MAP"
    echo "  已写出空的智能体路由表占位 → $AGENT_MAP"
  fi

  AGENT_TEMPLATE="$SRC/templates/agents.vhost.template"
  if [ -f "$AGENT_TEMPLATE" ]; then
    render_nginx "$AGENT_TEMPLATE" "$DST/sites-enabled/agents.conf"
    echo "==> 已渲染智能体通配兜底 vhost → $DST/sites-enabled/agents.conf"
  fi
fi

# Render after existing sites and the product map so their hosts take precedence.
for host in "${customer_portal_hosts[@]}"; do
  if awk -v host="$host" '$1 == "server_name" {
      for (i = 2; i <= NF; i++) {
        name = $i; sub(/;$/, "", name); if (name == host) found = 1
      }
    } END { exit !found }' "$DST/sites-enabled/"*.conf; then
    echo "Skipping customer portal host already routed to a site: $host" >&2
    continue
  fi
  if [ -f "$AGENT_MAP" ] && awk -v host="$host" '$1 == host { found=1 } END { exit !found }' "$AGENT_MAP"; then
    echo "Skipping customer portal host already routed to a product: $host" >&2
    continue
  fi
  VX_CUSTOMER_PORTAL_HOST="$host" envsubst '${VX_CUSTOMER_PORTAL_HOST}' \
    <"$customer_portal_template" >"$DST/sites-enabled/customer-portal-${host%%.*}.conf"
  echo "==> Rendered customer portal vhost: $host"
done

echo ""
# ── 站点接管档位：平台维护 / 临时门户（owner 2026-09-24）────────────────────
# 「现在站点对外是哪一面」以前散在两个 vhost 的注释里，换形态就要改配置发一次版。
# 现在是一个档位（off / maintenance / portal），每次同步按下面两处重算：
#
#   仓内默认  $SRC/site-takeover.defaults          —— 新机、或从没切过档时的答案
#   主机现场  /srv/vxture/runtime/site-takeover.state —— 不入仓、deploy 不覆盖
#
# 这就是「运维切的档活过下一次发版」的机制：state 在 runtime 下（人工维护区），
# 本脚本每次都把它重新读进来，而不是靠 sites-enabled 里留下的痕迹——那份目录
# 本脚本是先清后渲的，任何写在里面的现场状态都活不过一次同步。
#
# 顺序要紧：map 数据行必须在下面 `nginx -t` **之前**产出——conf.d/04-site-takeover.conf
# include 了它，文件不存在则 nginx -t 直接失败（与智能体路由表同一条教训）。
TAKEOVER_STATE_FILE="${TAKEOVER_STATE_FILE:-/srv/vxture/runtime/site-takeover.state}"
TAKEOVER_DEFAULTS_FILE="$SRC/site-takeover.defaults"
if [ ! -f "$TAKEOVER_DEFAULTS_FILE" ]; then
  echo "错误：找不到 $TAKEOVER_DEFAULTS_FILE" >&2
  exit 1
fi
if [ "$WORKBENCH_DESKTOP_ENABLED" = 1 ]; then
  cp "$ruyin_template" "$DST/sites-enabled/ruyin-api.conf"
fi

echo "==> 解析站点接管档位"
# 第三个参数 `prune`：现场状态里有一个已从登记表退役的域时，丢弃它并提示，而不是报错。
# 这里报错会让整次 deploy 失败（本脚本 set -e），等于「把一个域从接管登记表里摘掉」这
# 件事永远做不成——2026-09-24 把 ruyin.work 改成 301 时就会撞上这一条。拒绝该留在
# `35-site-takeover.sh`：人在敲命令，域名不在登记表里只可能是敲错。
TAKEOVER_RESOLVED="$(takeover_resolve \
  "$(cat "$TAKEOVER_DEFAULTS_FILE")" \
  "$(takeover_read_file "$TAKEOVER_STATE_FILE")" \
  prune)"
takeover_render_map "$TAKEOVER_RESOLVED" "$DST/conf.d/$TAKEOVER_MAP_BASENAME"
takeover_sync_pages "$SRC/html" /srv/vxture/data/nginx/html "$TAKEOVER_RESOLVED"
if [ -f "$TAKEOVER_STATE_FILE" ]; then
  echo "  现场档位来自 $TAKEOVER_STATE_FILE"
else
  echo "  $TAKEOVER_STATE_FILE 不存在，按仓内默认（切档用 35-site-takeover.sh）"
fi
# 每档一行。`printf '  %s\n' "$var"` 对一个含换行的变量只缩进第一行：它把整个变量
# 当**一个**参数，格式串不重复。
printf '%s\n' "$TAKEOVER_RESOLVED" | sed 's/^/  /'

echo "同步完成，目录内容："
find "$DST" -type f | sort
echo "$COMPOSE_DST"

# 如果 nginx 容器正在运行，测试配置并热重载
if docker inspect vxture-nginx &>/dev/null 2>&1; then
  echo ""
  echo "==> 检测到 vxture-nginx 容器运行中，执行配置测试..."
  docker exec vxture-nginx nginx -t
  docker exec vxture-nginx nginx -s reload
  echo "Nginx 已热重载"
else
  echo ""
  echo "  提示：vxture-nginx 容器未运行，配置将在 compose up 时生效"
fi

echo ""
echo "  !! 检查 SSL 证书是否已放置（compose up 前必须）："
echo "     ls -la /srv/vxture/data/nginx/ssl/live/vxture.com/"
echo ""
echo "  启动 nginx（首次或更新）："
echo "     docker compose -f /srv/vxture/data/nginx/compose.yml up -d"

# Product-edge mode survives ordinary re-renders. No mode is enabled implicitly.
if [ "${PRODUCT_EDGE_ACTIVATE:-0}" = "1" ]; then
  docker exec vx-product-edge-controller node /app/reconcile.mjs --verify
  printf '\"\" 1;\n' > "$DST/conf.d/product-edge-mode.active.inc.tmp"
  mv "$DST/conf.d/product-edge-mode.active.inc.tmp" "$DST/conf.d/product-edge-mode.active.inc"
fi
