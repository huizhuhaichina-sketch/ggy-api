/*
 * po0 防火墙自动加白（换新服务商后的适配版）
 * 兼容：Surge / Stash / Shadowrocket / Loon / Quantumult X
 *
 * ⚠️ 迁移说明（相对旧版 124.221.69.228 的改动）：
 *  1. API_BASE 换成新面板 https://www.guguyun.com/cany_tencentecs/firewall/
 *  2. token 前缀由 pgnfw_ 改为 ctecsfw_，parseTokenEntries 已同步
 *  3. 新面板路径把「实例」放进路径段（cany_tencentecs），不再由脚本拼接
 *  4. 保留了旧域名常量作为可选回退（LEGACY_API_BASE），
 *     若新面板临时改回旧路径，把 USE_LEGACY 置 true 即可，无需改其它代码
 *
 * 端点：POST <API_BASE><token>/add[?slot=N]
 *   把"当前请求源 IP"加入白名单，并回显
 *   {enabled, whitelist:[{ip,slot}], limit, currentIp}。token 走 URL 路径，无需
 *   Authorization 头。服务端对已在白名单的 IP 做幂等处理（重复请求不
 *   重复占坑、不推进淘汰队列），因此这里每次直接无脑请求。
 *   加白粒度为 C 段（/24）：条目和 currentIp 都归一化成 x.x.x.0/24 回显，
 *   同段内换 IP 不产生新写入。脚本用 sameC24() 做匹配，兼容新旧格式。
 *   白名单写满后按写入时间先进先出自动淘汰最旧 IP；API 无删除接口。
 *
 * 策略：
 * - 每次直接 POST 上报当前出口 IP，蜂窝与 WiFi/有线同等处理。
 * - 默认 slotless 写入：按 updated_at 触发 FIFO 淘汰，被挤出的设备靠自己的
 *   cron/事件几分钟内自动补回。
 * - 可选固定槽位：token 后加 @N（如 pgnfw_xxx@0）→ POST .../add?slot=N，
 *   把本机 IP 钉在槽位 N，**永不被淘汰**。槽位写入语义：
 *     · 本机 IP 已在该槽位 → 刷新 updated_at；
 *     · 槽位有旧 IP → 行级顶替，旧 IP 丢弃；
 *     · 本机 IP 已 slotless → 删 slotless 行升级到该槽位；
 *     · 本机 IP 已占用**别的**槽位 → 403 冲突，需先去 UI 删旧槽位（脚本会报 ❌）。
 * - 蜂窝（主接口 pdp_ip*）写入的 IP 仅做 📶 标记，便于面板识别。
 *
 * token 来源（优先级从高到低）：
 * 1. argument: tokens=<ctecsfw_xxx>[@槽位],<ctecsfw_yyy>（Surge/Loon/Stash/SR 模块参数）
 * 2. 持久化存储 key "ctecsfw_tokens"（Quantumult X 等不支持参数的客户端可用
 *    BoxJs 或一次性脚本写入；旧 key "po0fw_tokens" 仍会读取，便于平滑迁移）
 * 3. 下面的 INLINE_TOKENS 常量（自己维护脚本副本时直接填这里）
 */

// 已按你的需求预填。公开仓库里请清空这一行改用模块参数，
// 否则 token 会随代码一起公开（见 README 的脱敏说明）。
var INLINE_TOKENS = "ctecsfw_qeyaALhbDTanr6ZkN_o0IYR6m1pl_YRpE94SewQWwc8@1";

// 新服务商（鹅云/腾讯云 ECS 防火墙插件）
var API_BASE = "https://www.guguyun.com/cany_tencentecs/firewall/whitelist?token=";
// 旧服务商（迁移前的 124.221.69.228），留作回退
var LEGACY_API_BASE = "https://124.221.69.228/api/firewall/";
var USE_LEGACY = false;

var STORE_PREFIX = "po0_fw_";
var TOKENS_KEY = "ctecsfw_tokens";
var LEGACY_TOKENS_KEY = "po0fw_tokens";
var HIST_WINDOW_MS = 24 * 3600 * 1000; // 📶 标记的记账窗口

// token 前缀：新旧面板不同，两者都接受
var TOKEN_PREFIXES = ["ctecsfw_", "pgnfw_"];
var TOKEN_RE = /^(ctecsfw|pgnfw)_[A-Za-z0-9_-]+$/;

function currentApiBase() {
  return USE_LEGACY ? LEGACY_API_BASE : API_BASE;
}

/* ---------- 环境兼容层 ---------- */

var isQX = typeof $task !== "undefined";
var isSurgeLike = typeof $httpClient !== "undefined"; // Surge/Stash/Shadowrocket/Loon

// 客户端细分：各家注入的标识不同，Loon 有全局 $loon，
// Surge 系则在 $environment 里带 surge-version / shadowrocket-version 等字段。
var envInfo = "";
try {
  if (typeof $environment !== "undefined" && $environment) {
    envInfo = JSON.stringify($environment).toLowerCase();
  }
} catch (e) {}

var isLoon = typeof $loon !== "undefined" || envInfo.indexOf("loon") >= 0;
var isSurgeFamily =
  envInfo.indexOf("surge-version") >= 0 ||
  envInfo.indexOf("shadowrocket") >= 0 ||
  envInfo.indexOf("stash") >= 0;

// ⚠️ timeout 单位在不同客户端不一致：
//   Surge / Shadowrocket / Stash → 秒
//   Loon / Quantumult X          → 毫秒
// 写死 15 会让 Loon 只等 15 毫秒 → 必然超时 → 回调 error=null → 通知里显示 "(null)"。
// 无法判定时干脆不传 timeout，交给模块声明的 timeout=60 兜底，避免再踩单位坑。
var REQUEST_TIMEOUT = null;
if (isLoon || isQX) REQUEST_TIMEOUT = 15000;
else if (isSurgeFamily) REQUEST_TIMEOUT = 15;

function storeRead(key) {
  try {
    if (isQX) return $prefs.valueForKey(key);
    if (typeof $persistentStore !== "undefined") return $persistentStore.read(key);
  } catch (e) {}
  return null;
}

function storeWrite(value, key) {
  try {
    if (isQX) return $prefs.setValueForKey(value, key);
    if (typeof $persistentStore !== "undefined") return $persistentStore.write(value, key);
  } catch (e) {}
  return false;
}

function notify(title, subtitle, body) {
  try {
    if (isQX) $notify(title, subtitle, body);
    else if (typeof $notification !== "undefined") $notification.post(title, subtitle, body);
  } catch (e) {}
}

function safeDecodeURIComponent(s) {
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}

// 各客户端失败时回传的 error 五花八门：Loon 在网络瞬断 / TLS 握手失败时
// 直接回调 error=null，裸 String(null) 只会得到毫无信息量的 "null"。
function describeHttpError(error) {
  var text;
  if (error === null || error === undefined) text = "";
  else if (typeof error === "object")
    text = String(error.message || error.error || error.description || "");
  else text = String(error);
  text = text.replace(/^\s+|\s+$/g, "");
  if (text === "" || text === "null" || text === "undefined" || text === "{}") {
    return "网络请求失败（超时 / 握手失败 / 被拦截）";
  }
  return text;
}

function httpRequestOnce(method, opts) {
  return new Promise(function (resolve) {
    if (isQX) {
      opts.method = method;
      $task.fetch(opts).then(
        function (resp) {
          resolve({ body: resp.body, status: resp.statusCode });
        },
        // QX 失败回调参数就是 {error} 对象本身，不是 httpClient 那种 (error, resp, body)
        function (err) {
          resolve({ error: describeHttpError((err && err.error) || err) });
        }
      );
    } else if (isSurgeLike) {
      // 注意：不能把 $httpClient.post 解引用成局部变量再调用 —— Shadowrocket 的
      // $httpClient 是 ObjC 桥接对象，脱离对象调用会抛
      // "self type check failed for Objective-C instance method"。必须直调。
      var cb = function (error, response, body) {
        if (error) resolve({ error: describeHttpError(error) });
        else if (!response) resolve({ error: describeHttpError(error) });
        else resolve({ body: body, status: response.status || response.statusCode });
      };
      if (method === "POST") $httpClient.post(opts, cb);
      else $httpClient.get(opts, cb);
    } else {
      resolve({ error: "unsupported client" });
    }
  });
}

function delay(ms) {
  return new Promise(function (resolve) {
    if (typeof setTimeout === "function") setTimeout(resolve, ms);
    else resolve();
  });
}

// 移动网络下单次请求失败很常见（cron 触发时链路刚唤醒 / 切网瞬间）。
// 服务端对重复 IP 幂等，重试 POST /add 不会重复占坑或推进淘汰队列，因此可安全重试。
var HTTP_RETRY = 3;
var HTTP_RETRY_DELAY_MS = 1500;

// 服务端瞬时异常也值得重试：面板偶发返回裸 400（body 仅 "Error"）/ 5xx，
// 几秒后同一 token 即成功。规范 JSON 错误（如 token 无效 {"code":400,...}）不重试。
function isRetryableServerError(r) {
  if (!r || !r.status) return false;
  if (r.status >= 500 || r.status === 429) return true;
  if (r.status >= 200 && r.status < 300) return false;
  if (r.status === 403) return false; // 槽位冲突，重试无意义
  try {
    JSON.parse(r.body);
    return false; // 规范 JSON 错误 = 确定性失败，不重试
  } catch (e) {
    return true; // 非 JSON body（如裸 "Error"）= 服务端瞬时异常
  }
}

function httpRequest(method, opts, attempt) {
  attempt = attempt || 1;
  return httpRequestOnce(method, opts).then(function (r) {
    if (!r.error && !isRetryableServerError(r)) return r;
    if (attempt >= HTTP_RETRY) {
      if (r.error) r.error = r.error + "（已重试 " + HTTP_RETRY + " 次）";
      else r.retried = HTTP_RETRY;
      return r;
    }
    return delay(HTTP_RETRY_DELAY_MS * attempt).then(function () {
      return httpRequest(method, opts, attempt + 1);
    });
  });
}

function hasTokenPrefix(s) {
  for (var i = 0; i < TOKEN_PREFIXES.length; i++) {
    if (s.indexOf(TOKEN_PREFIXES[i]) === 0) return true;
  }
  return false;
}

function getArgumentTokens() {
  if (typeof $argument === "undefined" || $argument === null) return "";
  // Loon 插件 argument=[{tokens}] 会注入对象形态
  if (typeof $argument === "object") return String($argument.tokens || "");
  if (typeof $argument === "string") {
    var arg = $argument.replace(/^\s+|\s+$/g, "");
    if (!arg) return "";
    // Shadowrocket 等客户端可能把配置里的外层引号原样传入，先剥掉
    if (/^["'].*["']$/.test(arg)) arg = arg.slice(1, -1).replace(/^\s+|\s+$/g, "");
    // Loon 也可能注入 JSON 字符串
    if (arg.charAt(0) === "{") {
      try {
        return String(JSON.parse(arg).tokens || "");
      } catch (e) {}
    }
    // Surge/Stash 风格 tokens=xxx&...
    var pairs = arg.split("&");
    for (var i = 0; i < pairs.length; i++) {
      var idx = pairs[i].indexOf("=");
      if (idx > 0 && pairs[i].slice(0, idx).replace(/^\s+|\s+$/g, "") === "tokens") {
        return safeDecodeURIComponent(pairs[i].slice(idx + 1).replace(/^\s+|\s+$/g, ""));
      }
    }
    // 直接把整串当 token 填的兜底（如 Loon argument="ctecsfw_..."）
    if (hasTokenPrefix(arg)) return arg;
  }
  return "";
}

function parseTokenEntries(raw) {
  return String(raw || "")
    .split(/[,，|;、\s]+/)
    .map(function (s) {
      return s.replace(/^\s+|\s+$/g, "");
    })
    .filter(function (s) {
      return hasTokenPrefix(s);
    })
    .map(function (s) {
      var at = s.indexOf("@");
      if (at === -1) return { token: s, slot: null, invalidError: null };
      var tok = s.slice(0, at);
      var slotRaw = s.slice(at + 1);
      if (!/^\d+$/.test(slotRaw)) {
        return {
          token: tok,
          slot: null,
          invalidError: "槽位号 '@" + slotRaw + "' 无效（须为数字，如 @0）",
        };
      }
      return { token: tok, slot: parseInt(slotRaw, 10), invalidError: null };
    })
    .filter(function (item) {
      // 排除未替换的中文占位符（如 "ctecsfw_你的token"）
      if (/[^\x20-\x7E]/.test(item.token)) return false;
      if (!TOKEN_RE.test(item.token) && !item.invalidError) {
        item.invalidError = "token 含非法字符";
      }
      return true;
    });
}

function onCellular() {
  try {
    var iface =
      ($network.v4 && $network.v4.primaryInterface) ||
      ($network.v6 && $network.v6.primaryInterface) ||
      "";
    return iface.indexOf("pdp_ip") === 0;
  } catch (e) {
    return false; // 客户端不支持 $network 时按非蜂窝处理
  }
}

function finish(title, content, allOk) {
  if (isQX) {
    $done();
    return;
  }
  $done({
    title: title,
    content: content,
    icon: allOk ? "checkmark.shield" : "exclamationmark.shield",
    "icon-color": allOk ? "#34C759" : "#FF3B30",
  });
}

/* ---------- 业务逻辑 ---------- */

// 服务端按 C 段（/24）加白，条目可能是精确 IP 或 x.x.x.0/24。
// 任一侧为 /24 段时按前三段比较，两侧均为精确 IP 时要求全等。
function sameC24(a, b) {
  if (!a || !b) return false;
  a = String(a);
  b = String(b);
  if (a === b) return true;
  if (a.slice(-3) !== "/24" && b.slice(-3) !== "/24") return false;
  var pa = a.replace("/24", "").split(".");
  var pb = b.replace("/24", "").split(".");
  return (
    pa.length === 4 && pb.length === 4 && pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2]
  );
}

function readHistory(key) {
  try {
    var h = JSON.parse(storeRead(key) || "[]");
    if (!Array.isArray(h)) return [];
    var cutoff = Date.now() - HIST_WINDOW_MS;
    return h.filter(function (e) {
      return e && e.ts > cutoff;
    });
  } catch (e) {
    return [];
  }
}

// 新面板把「实例」放在路径里（如 cany_tencentecs），token 里不含，
// 所以这里统一用 currentApiBase() 拼接，切换服务商只改上面的常量。
function buildUrl(token, slot) {
  var url = currentApiBase() + encodeURIComponent(token) + "/add";
  if (slot !== null && slot !== undefined && slot !== "") {
    url += "?slot=" + encodeURIComponent(slot);
  }
  return url;
}

function apiCall(token, slot) {
  // token 走 URL 路径，命中 /add 即把当前出口 IP 加白；带 slot 则钉固定槽位
  var opts = {
    url: buildUrl(token, slot),
    headers: { "Content-Type": "application/json" },
    body: "",
  };
  if (REQUEST_TIMEOUT !== null) opts.timeout = REQUEST_TIMEOUT;

  return httpRequest("POST", opts).then(function (r) {
    if (r.error) return { error: r.error };
    var data = null;
    try {
      data = JSON.parse(r.body);
    } catch (e) {}
    // 带槽位写入且本机 IP 已占用别的槽位 → 服务端 403 冲突，需去 UI 删旧槽位
    if (r.status === 403) {
      return {
        error: "槽位冲突：本机 IP 已在其它槽位，请先去 UI 删除",
        conflict: true,
        currentIp: data && data.currentIp,
      };
    }
    var errStatus = r.status && (r.status < 200 || r.status >= 300) ? r.status : 0;
    if (!errStatus && data && typeof data.code === "number" && data.code >= 400) {
      errStatus = data.code;
    }
    if (errStatus) {
      // 新面板 404 会返回整页 HTML，不能直接塞进通知，统一截断并提示路径
      var rawBody = String(r.body || "");
      var isHtml = /^\s*</.test(rawBody);
      var msg =
        (data && (data.message || data.error)) ||
        (isHtml
          ? "返回 HTML 而非 JSON，检查 API_BASE / 实例路径 / token 是否正确"
          : rawBody.replace(/^\s+|\s+$/g, "").slice(0, 80)) ||
        "请求被拒绝";
      var retrySuffix = r.retried ? "（已重试 " + r.retried + " 次）" : "";
      return { error: "HTTP " + errStatus + ": " + msg + retrySuffix };
    }
    if (!data || typeof data !== "object") {
      return { error: "响应异常: " + String(r.body).slice(0, 80) };
    }
    // whitelist 元素为 {ip, slot} 对象（旧版曾是纯 IP 字符串）：记下 ip→slot 再摊平成 IP 数组
    var raw = Array.isArray(data.whitelist) ? data.whitelist : [];
    data.slotOf = {};
    raw.forEach(function (e) {
      if (e && typeof e === "object" && e.slot !== null && e.slot !== undefined) {
        data.slotOf[e.ip] = e.slot;
      }
    });
    data.whitelist = raw.map(function (e) {
      return e && typeof e === "object" ? e.ip : e;
    });
    data.applied =
      data.enabled === true &&
      data.whitelist.some(function (ip) {
        return sameC24(ip, data.currentIp);
      });
    return data;
  });
}

function ensureWhitelisted(item, index) {
  var kvState = STORE_PREFIX + index;
  var kvHist = STORE_PREFIX + "hist_" + index;
  var cellular = onCellular();
  var ctx = { kvState: kvState, kvHist: kvHist, slot: item.slot };

  if (item.invalidError) {
    ctx.st = { error: item.invalidError };
    return Promise.resolve(ctx);
  }

  // 服务端对重复 IP 幂等，直接请求 /add 即可，无需先查
  return apiCall(item.token, item.slot).then(function (st) {
    if (st.applied) {
      var hist = readHistory(kvHist);
      var last = hist.length ? hist[hist.length - 1] : null;
      if (!last || last.ip !== st.currentIp) {
        hist.push({ ip: st.currentIp, src: cellular ? "cell" : "fixed", ts: Date.now() });
        storeWrite(JSON.stringify(hist.slice(-10)), kvHist);
      }
    }
    ctx.st = st;
    return ctx;
  });
}

function isCellIpInHistory(hist, ip) {
  for (var i = 0; i < hist.length; i++) {
    if (hist[i].src === "cell" && sameC24(hist[i].ip, ip)) return true;
  }
  return false;
}

// 每 token 一行：不含 token，只含白名单/坑位信息；蜂窝加的 IP 标 📶
function describe(index, ctx) {
  var st = ctx.st;
  var pin = ctx.slot !== null && ctx.slot !== undefined && ctx.slot !== "" ? " 📌" + ctx.slot : "";
  var head = "#" + (index + 1) + pin + " ";
  if (st.error) return head + "❌ " + st.error;
  if (st.enabled === false) return head + "⚠️ 防火墙未启用";
  var limit = st.limit || 5;
  var list = Array.isArray(st.whitelist) ? st.whitelist : [];
  if (!st.applied) return head + "❌ 加白未生效 " + list.length + "/" + limit;

  var hist = readHistory(ctx.kvHist);
  var slotOf = st.slotOf || {};
  var ips = list
    .map(function (ip) {
      var slotTag = slotOf[ip] !== undefined ? " 📌" + slotOf[ip] : "";
      var cellTag = isCellIpInHistory(hist, ip) ? " 📶" : "";
      return ip + slotTag + cellTag + (sameC24(ip, st.currentIp) ? " ←" : "");
    })
    .join("\n    ");
  return head + "✅ " + list.length + "/" + limit + "\n    " + ips;
}

// 读 token：模块参数 > 新 key > 旧 key（迁移兼容）> INLINE_TOKENS
function loadTokens() {
  return (
    parseTokenEntries(getArgumentTokens()).length
      ? parseTokenEntries(getArgumentTokens())
      : parseTokenEntries(storeRead(TOKENS_KEY) || storeRead(LEGACY_TOKENS_KEY) || "").length
      ? parseTokenEntries(storeRead(TOKENS_KEY) || storeRead(LEGACY_TOKENS_KEY) || "")
      : parseTokenEntries(INLINE_TOKENS || "")
  );
}

(function main() {
  try {
    var tokens = loadTokens();

    if (tokens.length === 0) {
      notify(
        "po0 防火墙加白",
        "未配置 token",
        "模块参数 tokens / 存储 key " +
          TOKENS_KEY +
          " / 脚本内 INLINE_TOKENS 三选一填入 ctecsfw_ token"
      );
      finish("po0 加白：未配置 token", "请填入 ctecsfw_ token，多个用 , 或 | 分割", false);
      return;
    }

    Promise.all(
      tokens.map(function (t, i) {
        return ensureWhitelisted(t, i);
      })
    )
      .then(function (results) {
        var okCount = 0;
        var exitIp = "?";
        var lines = [];
        var changed = false;

        for (var i = 0; i < results.length; i++) {
          var st = results[i].st;
          if (st.applied) okCount++;
          if (st.currentIp) exitIp = st.currentIp;
          lines.push(describe(i, results[i]));

          var slotKey =
            results[i].slot !== null && results[i].slot !== undefined ? String(results[i].slot) : "-";
          var state = (st.currentIp || "?") + "|" + (st.applied ? "1" : "0") + "|" + slotKey;
          if (storeRead(results[i].kvState) !== state) {
            storeWrite(state, results[i].kvState);
            changed = true;
          }
        }

        var allOk = okCount === results.length;
        var title =
          "po0 加白 " +
          okCount +
          "/" +
          results.length +
          " · 出口 " +
          exitIp +
          (onCellular() ? " 📶" : "");
        var content = lines.join("\n");

        // 成功态仅在出口 IP / 加白状态 / 槽位变化时通知；失败/未生效必须每次弹，
        // 否则持久化状态相同（都是失败）时 changed=false 会把错误静默吞掉。
        if (changed || !allOk) {
          notify("po0 防火墙加白", title, content);
        }
        finish(title, content, allOk);
      })
      .catch(function (e) {
        var msg = String(e && e.message ? e.message : e);
        notify("po0 防火墙加白", "脚本异常", msg);
        finish("po0 加白：脚本异常", msg, false);
      });
  } catch (e) {
    var msg = String(e && e.message ? e.message : e);
    notify("po0 防火墙加白", "脚本异常", msg);
    finish("po0 加白：脚本异常", msg, false);
  }
})();
