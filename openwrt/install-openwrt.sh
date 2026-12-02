#!/bin/sh
# po0fw - po0 防火墙自动加白（PC / 软路由 / Termux 通用版）
# 适配新服务商 guguyun.com / cany_tencentecs
#
# 用法:
#   PO0FW_TOKENS="ctecsfw_xxx" ./po0fw.sh          # 环境变量方式
#   ./po0fw.sh ctecsfw_xxx,ctecsfw_yyy@0           # 参数方式（多 token 逗号/| 分割, @N 固定槽位）
#   ./po0fw.sh status [ctecsfw_xxx]                # 只看状态不加白
#   ./po0fw.sh uninstall                           # 卸载定时任务、配置与已安装脚本
#   ./po0fw.sh --help                              # 查看帮助
#
# 配置文件（可选，优先级低于环境变量/参数）:
#   /etc/po0fw.conf 或 ~/.config/po0fw/po0fw.conf
#   内容示例: PO0FW_TOKENS="ctecsfw_xxx,ctecsfw_yyy@0"
#
# ⚠️ API 说明 —— 与旧版 (124.221.69.228) 的协议差异，共 6 处：
#   1. 【方法】GET，不是 POST。POST 一律 404（返回整页 HTML）。
#   2. 【路径】/cany_tencentecs/firewall/whitelist?token=<TOKEN>，
#      不是 /api/firewall/<token>/add。token 是 query 参数。
#   3. 【槽位】槽位拼进 token 本身：token=<TOKEN>@N，不是 ?slot=N。
#      ?slot=N 会被服务端忽略。
#   4. 【响应】{"status":200,"msg":"...","data":{...}}，
#      没有旧的 enabled / limit / whitelist / currentIp 字段。
#      data.cidr 才是本次加白结果；data.action 表示服务端做了什么。
#   5. 【幂等】IP 已在白名单 → action=exists、changed=0、不推进 FIFO 淘汰。
#      失败时 HTTP 状态也是 200，必须看 body 里的 status。
#   6. 【粒度】entry_policy=single_ip、prefix_length=32 —— 加白的是单个 IP，
#      不是 /24 网段。旧的 same_c24() 会把同 C 段的不同 IP 误判为已加白，
#      已换成 same_ip()。
#
# API 请求无需自行探测出口 IP，服务端按来源 IP 自动识别并幂等加白。
# 注意：如果本机流量走代理，加进去的会是代理节点 IP，请为 guguyun.com 配直连。

set -u

PATH="${PATH:+$PATH:}/usr/local/sbin:/usr/local/bin:/opt/homebrew/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export PATH

API_BASE="${PO0FW_API:-}"
EXPLICIT_CONF="${PO0FW_CONF:-}"
# --globoff：URL 里的 @ 不能被 curl 当成上传文件语法
CURL_BASE_OPTS="-4sS --globoff --connect-timeout 10 -m 20"
HTTP_RETRY=3

usage() {
  cat <<'EOF'
用法:
  po0fw                             读取配置并执行加白
  po0fw <tokens>                    使用指定 token 加白（多个用 , 或 | 分隔，可带 @槽位）
  po0fw status [tokens]             只读查询白名单状态（不触发写入或淘汰）
  po0fw uninstall                   卸载定时任务、hotplug、配置文件与已安装的 po0fw
  po0fw -h | --help                 显示此帮助信息

示例:
  po0fw ctecsfw_xxx@0,ctecsfw_yyy
  PO0FW_TOKENS="ctecsfw_xxx" po0fw status
EOF
}

log() {
  ts=$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || true)
  if [ -n "$ts" ]; then
    printf '[po0fw %s] %s\n' "$ts" "$*"
  else
    printf '[po0fw] %s\n' "$*"
  fi
}

run_uninstall() {
  is_root=0
  [ "$(id -u 2>/dev/null || printf 1)" = "0" ] && is_root=1

  if [ "$is_root" = "1" ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    if [ -f /etc/systemd/system/po0fw.timer ] || [ -f /etc/systemd/system/po0fw.service ]; then
      systemctl disable --now po0fw.timer >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/po0fw.timer /etc/systemd/system/po0fw.service
      systemctl daemon-reload >/dev/null 2>&1 || true
      log "已移除 systemd 定时任务 (po0fw.timer)"
    fi
  fi

  if [ "$is_root" = "1" ] && [ -f /etc/crontabs/root ]; then
    if grep -q 'po0fw' /etc/crontabs/root 2>/dev/null; then
      sed -i '\#po0fw#d' /etc/crontabs/root
      /etc/init.d/cron restart >/dev/null 2>&1 || true
      log "已清理 OpenWrt crontab 条目"
    fi
  fi

  if command -v crontab >/dev/null 2>&1; then
    if crontab -l 2>/dev/null | grep -q 'po0fw'; then
      ( crontab -l 2>/dev/null | grep -v 'po0fw' || true ) | crontab -
      log "已清理当前用户 crontab 条目"
    fi
  fi

  if [ "$is_root" = "1" ] && [ -f /etc/hotplug.d/iface/99-po0fw ]; then
    rm -f /etc/hotplug.d/iface/99-po0fw
    log "已移除 OpenWrt hotplug 触发器 (/etc/hotplug.d/iface/99-po0fw)"
  fi

  user_conf="${XDG_CONFIG_HOME:-${HOME:-}/.config}/po0fw/po0fw.conf"
  for cf in "$EXPLICIT_CONF" "$user_conf" "${PREFIX:-/data/data/com.termux/files/usr}/etc/po0fw.conf"; do
    if [ -n "$cf" ] && [ -f "$cf" ]; then
      rm -f "$cf"
      rmdir "$(dirname "$cf")" 2>/dev/null || true
      log "已删除配置文件 $cf"
    fi
  done
  if [ "$is_root" = "1" ] && [ -f /etc/po0fw.conf ]; then
    rm -f /etc/po0fw.conf
    log "已删除配置文件 /etc/po0fw.conf"
  fi

  # 仅删除安装在标准 bin 目录下的可执行副本，绝不误删源码仓库中的 po0fw.sh
  for bp in \
    "${XDG_BIN_HOME:-${HOME:-}/.local/bin}/po0fw" \
    "${PREFIX:-/data/data/com.termux/files/usr}/bin/po0fw"; do
    if [ -n "$bp" ] && [ -f "$bp" ]; then
      rm -f "$bp"
      log "已删除主程序 $bp"
    fi
  done
  if [ "$is_root" = "1" ]; then
    for sbp in /usr/local/bin/po0fw /usr/bin/po0fw; do
      if [ -f "$sbp" ]; then
        rm -f "$sbp"
        log "已删除主程序 $sbp"
      fi
    done
    rm -f /tmp/po0fw.log 2>/dev/null || true
  fi

  log "✅ po0fw 已完成卸载"
  exit 0
}

MODE="add"
ARG_TOKENS=""
case "${1:-}" in
  -h|--help|help)
    usage
    exit 0
    ;;
  uninstall|remove)
    run_uninstall
    ;;
  -*)
    printf 'po0fw: 未知选项: %s\n' "$1" >&2
    usage >&2
    exit 2
    ;;
  status)
    MODE="status"
    case "${2:-}" in
      -h|--help|help)
        usage
        exit 0
        ;;
      -*)
        printf 'po0fw: 未知选项: %s\n' "$2" >&2
        usage >&2
        exit 2
        ;;
      *)
        ARG_TOKENS="${2:-}"
        ;;
    esac
    ;;
  "") ;;
  *) ARG_TOKENS="$1" ;;
esac

# 安全解析配置文件（纯文本解析，不执行任意 shell 命令）
# 同时兼容 PO0FW_TOKENS="ctecsfw_xxx" 键值写法与纯 token 行写法
CONF_TOKENS=""
CONF_API=""
parse_conf_file() {
  conf_file="$1"
  [ -f "$conf_file" ] && [ -r "$conf_file" ] || return 1
  while IFS= read -r raw_line || [ -n "$raw_line" ]; do
    line=$(printf '%s' "$raw_line" | tr -d '\r')
    line=$(printf '%s' "$line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    case "$line" in
      ""|\#*) continue ;;
      export\ PO0FW_TOKENS=*|PO0FW_TOKENS=*)
        val=${line#*PO0FW_TOKENS=}
        val=$(printf '%s' "$val" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
        case "$val" in
          \"*\") val=${val#\"}; val=${val%\"} ;;
          \'*\') val=${val#\'}; val=${val%\'} ;;
        esac
        CONF_TOKENS="$val"
        ;;
      export\ PO0FW_API=*|PO0FW_API=*)
        val=${line#*PO0FW_API=}
        val=$(printf '%s' "$val" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
        case "$val" in
          \"*\") val=${val#\"}; val=${val%\"} ;;
          \'*\') val=${val#\'}; val=${val%\'} ;;
        esac
        CONF_API="$val"
        ;;
      ctecsfw_*|pgnfw_*)
        if [ -z "$CONF_TOKENS" ]; then
          CONF_TOKENS="$line"
        else
          CONF_TOKENS="$CONF_TOKENS,$line"
        fi
        ;;
    esac
  done < "$conf_file"
  return 0
}

resolve_conf_path() {
  if [ -n "$EXPLICIT_CONF" ]; then
    printf '%s\n' "$EXPLICIT_CONF"
    return
  fi
  user_conf="${XDG_CONFIG_HOME:-${HOME:-}/.config}/po0fw/po0fw.conf"
  if [ "$(id -u 2>/dev/null || printf 0)" != "0" ] && [ -f "$user_conf" ]; then
    printf '%s\n' "$user_conf"
    return
  fi
  if [ -f "/etc/po0fw.conf" ]; then
    printf '%s\n' "/etc/po0fw.conf"
    return
  fi
  if [ -f "$user_conf" ]; then
    printf '%s\n' "$user_conf"
    return
  fi
  printf '%s\n' "/etc/po0fw.conf"
}

CONF=$(resolve_conf_path)
TOKENS="${ARG_TOKENS:-${PO0FW_TOKENS:-}}"
if [ -z "$TOKENS" ] || [ -z "$API_BASE" ]; then
  parse_conf_file "$CONF" || true
  [ -z "$TOKENS" ] && TOKENS="$CONF_TOKENS"
  [ -z "$API_BASE" ] && API_BASE="$CONF_API"
fi
# 新服务商端点：token 作为 query 参数
API_BASE="${API_BASE:-https://www.guguyun.com/cany_tencentecs/firewall/whitelist?token=}"

if [ -z "$TOKENS" ]; then
  printf 'po0fw: 未配置 token。请设置 PO0FW_TOKENS 或写入 %s\n' "$CONF" >&2
  exit 1
fi

# 并发防抖锁：避免 OpenWrt 多接口 hotplug 与 cron 同一时刻并发踩踏
LOCK_DIR=""
cleanup_lock() {
  if [ -n "$LOCK_DIR" ] && [ -d "$LOCK_DIR" ]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
}

if [ "$MODE" = "add" ]; then
  candidate_lock="${TMPDIR:-/tmp}/po0fw-$(id -u 2>/dev/null || printf 0).lock"
  if ! mkdir "$candidate_lock" 2>/dev/null; then
    old_pid=""
    [ -f "$candidate_lock/pid" ] && old_pid=$(cat "$candidate_lock/pid" 2>/dev/null || true)
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      waited=0
      while [ "$waited" -lt 3 ] && [ -d "$candidate_lock" ] && kill -0 "$old_pid" 2>/dev/null; do
        sleep 1
        waited=$((waited + 1))
      done
      if ! mkdir "$candidate_lock" 2>/dev/null; then
        log "已有实例正在运行 (PID ${old_pid})，跳过本次重复触发"
        exit 0
      fi
    else
      rm -rf "$candidate_lock" 2>/dev/null || true
      mkdir "$candidate_lock" 2>/dev/null || candidate_lock=""
    fi
  fi
  if [ -n "$candidate_lock" ] && [ -d "$candidate_lock" ]; then
    LOCK_DIR="$candidate_lock"
    printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
    trap cleanup_lock EXIT HUP INT TERM
  fi
fi

# 规范化单行 JSON 并还原转义斜杠 \/ -> /
normalize_json() {
  printf '%s' "$1" | tr -d '\r\n' | sed 's#\\\\*/#/#g'
}

# ---------- 新响应结构解析 -------------------------------
# 成功结构: {"status":200,"msg":"...","data":{...}}
# data.cidr       本次加白的 CIDR（如 113.106.117.10/32）
# data.action     exists / slot_move / added / replaced / ...
# data.changed    1 = 服务端确实做了改动，0 = 无变化
# data.mode       fixed / fifo
# data.matched_slot  服务端匹配到的槽位
# data.removed_cidr  被 FIFO 淘汰的条目
# data.prefix_length 32 = 单 IP
# 失败结构: {"status":400,"msg":"白名单分享链接无效或已失效","data":[]}

json_status() {
  printf '%s\n' "$1" | sed -n 's/.*"status"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p'
}

json_msg() {
  printf '%s\n' "$1" | sed -n 's/.*"msg"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'
}

# 字段可能出现在任意嵌套深度，用宽松匹配取出字符串值
json_data_field() {
  printf '%s\n' "$1" | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p"
}

# null 字段（如 "slot":null）取不出值，返回空串
json_data_number() {
  printf '%s\n' "$1" | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p"
}

json_data_action() {
  json_data_field "$1" "action"
}

json_data_cidr() {
  json_data_field "$1" "cidr"
}

json_data_prefix() {
  json_data_number "$1" "prefix_length"
}

# 判断响应体是否为"服务端拒绝"（body.status 非 2xx）
# ⚠️ 新面板失败时 HTTP 状态是 200，真结果在 body.status 里
json_is_rejected() {
  st=$(json_status "$1")
  [ -n "$st" ] || return 1
  [ "$st" -lt 200 ] 2>/dev/null && return 0
  [ "$st" -ge 300 ] 2>/dev/null && return 0
  return 1
}

# 判断响应体是否为成功结构（有 status 且 2xx，且有 data.cidr）
json_has_cidr() {
  cidr=$(json_data_cidr "$1")
  [ -n "$cidr" ]
}

action_label() {
  case "$1" in
    exists)     printf '%s' "已存在，无需变更" ;;
    slot_move)  printf '%s' "已迁移到固定槽位" ;;
    added)      printf '%s' "已新增" ;;
    replaced)   printf '%s' "已替换最旧条目" ;;
    "")         printf '%s' "-" ;;
    *)          printf '%s' "$1" ;;
  esac
}

# 加白粒度是 /32 单 IP，必须精确比较，不能按 C 段合并
norm_ip() {
  ip="$1"
  case "$ip" in
    */32) printf '%s' "${ip%/32}" ;;
    *)    printf '%s' "$ip" ;;
  esac
}

same_ip() {
  a=$(norm_ip "$1")
  b=$(norm_ip "$2")
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" = "$b" ]
}

# 判断服务端响应是否属于可自愈的瞬时错误（网络失败 / 5xx / 非 JSON 的裸 400 "Error"）
is_retryable_response() {
  rc="$1"
  code="$2"
  body="$3"
  [ "$rc" -ne 0 ] && return 0
  case "$code" in
    ""|000|5[0-9][0-9]|429) return 0 ;;
    2[0-9][0-9]|403) return 1 ;;
  esac
  trimmed=$(printf '%s' "$body" | tr -d '\r\n' | sed 's/^[[:space:]]*//')
  case "$trimmed" in
    \{*) return 1 ;;
    *) return 0 ;;
  esac
}

HTTP_BODY=""
HTTP_CODE=""
HTTP_ERR=""
HTTP_RETRIES_EXHAUSTED=0
# 现在是 GET + --globoff（token 里的 @ 不能被 curl 当成文件语法）
http_request() {
  url="$1"
  attempt=1
  while :; do
    HTTP_BODY=""
    HTTP_CODE=""
    HTTP_ERR=""
    HTTP_RETRIES_EXHAUSTED=0
    # shellcheck disable=SC2086
    raw=$(curl $CURL_BASE_OPTS -H 'Accept: application/json' -w '\n__HTTP_STATUS__:%{http_code}' "$url" 2>&1)
    rc=$?

    case "$raw" in
      *__HTTP_STATUS__:*)
        HTTP_CODE=${raw##*__HTTP_STATUS__:}
        HTTP_CODE=$(printf '%s' "$HTTP_CODE" | tr -d '\r\n ')
        HTTP_BODY=${raw%__HTTP_STATUS__:*}
        HTTP_BODY=$(printf '%s' "$HTTP_BODY" | sed '$s/\r$//')
        ;;
      *)
        HTTP_BODY="$raw"
        HTTP_CODE="000"
        ;;
    esac

    if ! is_retryable_response "$rc" "$HTTP_CODE" "$HTTP_BODY"; then
      [ "$rc" -ne 0 ] && HTTP_ERR="$HTTP_BODY"
      return 0
    fi

    if [ "$attempt" -ge "$HTTP_RETRY" ]; then
      HTTP_RETRIES_EXHAUSTED=1
      if [ "$rc" -ne 0 ]; then
        HTTP_ERR="${HTTP_BODY}（已重试 ${HTTP_RETRY} 次）"
      fi
      return 0
    fi

    sleep "$attempt"
    attempt=$((attempt + 1))
  done
}

# 把 token + 槽位拼成完整请求 URL。
# 槽位是 token 的一部分（<TOKEN>@N），不是 ?slot=N —— 后者服务端会忽略。
build_url() {
  tok="$1"
  slot="$2"
  if [ -n "$slot" ]; then
    full="${tok}@${slot}"
  else
    full="$tok"
  fi
  # 把 @ 编码成 %40，与 --globoff 双保险，避免各版本 curl 语义差异
  full=$(printf '%s' "$full" | sed 's/@/%40/g')
  printf '%s%s' "$API_BASE" "$full"
}

# 将各种常见分隔符（英文/中文逗号、竖线、分号、顿号、空白）统一为空格切分
NORMALIZED_TOKENS=$(printf '%s' "$TOKENS" | sed 's/，/ /g; s/、/ /g' | tr ',|;\r\n\t' '      ')

FAIL=0
IDX=0
for entry in $NORMALIZED_TOKENS; do
  [ -z "$entry" ] && continue
  IDX=$((IDX + 1))
  tok=${entry%%@*}
  slot=""
  case "$entry" in
    *@*) slot=${entry#*@} ;;
  esac
  short=$(printf '%s' "$tok" | cut -c1-12)

  # 校验 token 与槽位合法性，避免向服务端发送畸形查询串
  case "$tok" in
    ctecsfw_*[!A-Za-z0-9_-]*|pgnfw_*[!A-Za-z0-9_-]*|*[!A-Za-z0-9_-]*)
      log "#$IDX ${short}… ❌ 无效 token 格式（含非法字符）"
      FAIL=1
      continue
      ;;
    ctecsfw_?*|pgnfw_?*)
      ;;
    *)
      log "#$IDX ${short}… ❌ 无效 token 格式（应以 ctecsfw_ 开头，旧前缀 pgnfw_ 也接受）"
      FAIL=1
      continue
      ;;
  esac

  if [ -n "$slot" ]; then
    case "$slot" in
      *[!0-9]*)
        log "#$IDX ${short}… ❌ 无效槽位号 '@$slot'（须为非负整数，如 @0）"
        FAIL=1
        continue
        ;;
    esac
    # 消除多余前导零（如 00 -> 0）
    slot=$(printf '%s' "$slot" | sed 's/^0*\([0-9]\)/\1/')
  else
    case "$entry" in
      *@)
        log "#$IDX ${short}… ❌ 槽位号不能为空（如 ctecsfw_xxx@0）"
        FAIL=1
        continue
        ;;
    esac
  fi

  if [ "$MODE" = "status" ]; then
    # 新端点没有独立的只读接口：GET whitelist 本身就是幂等的，
    # IP 已存在只返回 action=exists / changed=0，不会推进 FIFO 淘汰队列。
    # 因此 status 直接复用同一端点即可，不会产生副作用。
    http_request "$(build_url "$tok" "")"
    norm=$(normalize_json "$HTTP_BODY")
    retry_note=""
    [ "$HTTP_RETRIES_EXHAUSTED" = "1" ] && retry_note="（已重试 ${HTTP_RETRY} 次）"

    if [ -n "$HTTP_ERR" ]; then
      log "#$IDX ${short}… ❌ 查询失败: $HTTP_ERR"
      FAIL=1
      continue
    fi
    if json_is_rejected "$norm"; then
      st=$(json_status "$norm")
      detail=$(json_msg "$norm")
      [ -z "$detail" ] && detail="请求被拒绝"
      # 槽位号越界 / token 不存在都会落到这里，文案相同，提示里带上排查方向
      case "$detail" in
        *分享链接无效*) detail="$detail（检查 token 是否正确、槽位号是否越界）" ;;
      esac
      log "#$IDX ${short}… ❌ 查询失败 (status $st): ${detail}${retry_note}"
      FAIL=1
      continue
    fi

    cidr=$(norm_ip "$(json_data_cidr "$norm")")
    act=$(json_data_action "$norm")
    if [ -z "$cidr" ]; then
      log "#$IDX ${short}… ❌ 响应异常: ${norm:-无响应体}${retry_note}"
      FAIL=1
      continue
    fi
    slot_show="-"
    [ -n "$slot" ] && slot_show="槽位 $slot"
    log "#$IDX ${short}… 当前出口 ${cidr} · ${slot_show} · $(action_label "$act")"
  fi

  # ---- 加白（GET，幂等） ----
  http_request "$(build_url "$tok" "$slot")"
  norm=$(normalize_json "$HTTP_BODY")
  retry_note=""
  [ "$HTTP_RETRIES_EXHAUSTED" = "1" ] && retry_note="（已重试 ${HTTP_RETRY} 次）"

  if [ -n "$HTTP_ERR" ]; then
    log "#$IDX ${short}… ❌ 请求失败: $HTTP_ERR"
    FAIL=1
    continue
  fi
  # 拼错路径 / 用了 POST 时服务端回整页 HTML
  case "$norm" in
    \<*)
      log "#$IDX ${short}… ❌ 返回 HTML 而非 JSON（多为路径或方法错误，本接口须用 GET）"
      FAIL=1
      continue
      ;;
  esac
  # ⚠️ 关键：失败时 HTTP 状态也是 200，真结果在 body.status 里
  if json_is_rejected "$norm"; then
    st=$(json_status "$norm")
    detail=$(json_msg "$norm")
    [ -z "$detail" ] && detail="请求被拒绝"
    case "$detail" in
      *分享链接无效*) detail="$detail（检查 token 是否正确、槽位号是否越界）" ;;
    esac
    log "#$IDX ${short}… ❌ 请求被拒绝 (status $st): ${detail}${retry_note}"
    FAIL=1
    continue
  fi
  if [ "$HTTP_CODE" -ge 400 ] 2>/dev/null; then
    detail=$(json_msg "$norm")
    [ -z "$detail" ] && detail=${norm:-无响应体}
    log "#$IDX ${short}… ❌ 请求失败 (HTTP $HTTP_CODE): ${detail}${retry_note}"
    FAIL=1
    continue
  fi

  cidr=$(json_data_cidr "$norm")
  act=$(json_data_action "$norm")
  changed=$(json_data_number "$norm" "changed")
  matched_slot=$(json_data_number "$norm" "matched_slot")
  removed=$(json_data_field "$norm" "removed_cidr")
  prefix=$(json_data_prefix "$norm")

  if [ -z "$cidr" ]; then
    log "#$IDX ${short}… ❌ 加白未生效（服务端未返回 cidr）: ${norm:-无响应体}${retry_note}"
    FAIL=1
    continue
  fi

  line=$(norm_ip "$cidr")
  # prefix_length=32 时标明是单 IP 加白，避免误以为加了整个 C 段
  [ "$prefix" = "32" ] && line="$line（单 IP）"
  # 展示槽位统一用「本次请求传入的槽位」，不用服务端回显值，避免 slot_move 时误导
  if [ -n "$slot" ]; then
    line="$line · 槽位 $slot"
  else
    line="$line · FIFO"
  fi
  line="$line · $(action_label "$act")"
  [ -n "$changed" ] && [ "$changed" != "0" ] && line="$line changed=$changed"
  [ -n "$removed" ] && line="$line · 淘汰 $(norm_ip "$removed")"

  if [ "$act" = "exists" ]; then
    log "#$IDX ${short}… ✅ $line"
  else
    log "#$IDX ${short}… ✅ $line"
  fi
done

if [ "$IDX" -eq 0 ]; then
  printf 'po0fw: 未解析到有效 token。请检查 PO0FW_TOKENS 或 %s\n' "$CONF" >&2
  exit 1
fi

exit $FAIL
