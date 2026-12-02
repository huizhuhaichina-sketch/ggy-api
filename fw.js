/*
 * po0 防火墙自动加白 —— 新服务商 guguyun.com / cany_tencentecs 版本
 * 兼容：Surge / Stash / Shadowrocket / Loon / Quantumult X
 *
 * ⚠️ 与旧版 (124.221.69.228) 的协议差异 —— 共 6 处，缺一处就不工作：
 *
 *  1. 【方法】GET，不是 POST。POST 一律 404（返回整页 HTML）。
 *  2. 【路径】/firewall/whitelist?token=<TOKEN>，不是 /firewall/<token>/add。
 *     token 是 query 参数；把 token 拼进路径段会被当成非法分享链接。
 *  3. 【槽位】槽位是 token 的一部分：token=<TOKEN>@N，不是 ?slot=N。
 *     ?slot=N 会被忽略（实测得到的 mode=fixed 只是上一次调用的残留）。
 *  4. 【响应】{"status":200,"msg":"...","data":{...}}，
 *     没有旧的 enabled / limit / whitelist / currentIp 字段。
 *     data.cidr 才是本次加白结果；data.action 表示服务端做了什么。
 *  5. 【幂等】可放心重复调用：IP 已在白名单 → action=exists、changed=0、
 *     不推进 FIFO 淘汰队列。失败时也是 HTTP 200，要看 body 里的 status。
 *  6. 【粒度】entry_policy=single_ip、prefix_length=32 —— 加白的是单个 IP，
 *     **不是 /24 网段**。旧的 sameC24() 在这种模式下会把同 C 段的不同 IP
 *     误判为"已加白"，已换成 sameIp()。
 *
 * data.action 取值（实测）：
 *   exists      已存在，未变更（changed=0）
 *   slot_move   迁移到固定槽位（changed=1）
 *   （新增/替换 FIFO 中最旧条目时 action 为其它值，脚本按"已生效"处理）
 *
 * 槽位语义（实测，与旧版不同）：
 *   - token 带 @N  → mode=fixed，把当前 IP 钉在槽位 N，并回写 matched_slot=N。
 *   - token 不带   → mode=fifo，按写入时间先进先出淘汰最旧条目。
 *   - 在已有槽位之间切换（@0 → @2 → @0）服务端会直接搬，**不报 403**；
 *     不存在旧版的"槽位冲突"错误。
 *   - 槽位号越界（如 @99）不报错，而是整体返回 status=400
 *     "白名单分享链接无效或已失效"，脚本已特殊提示。
 *
 * token 来源（优先级从高到低）：
 * 1. argument: tokens=<ctecsfw_xxx>[@槽位],<ctecsfw_yyy>（Surge/Loon/Stash/SR 模块参数）
 * 2. 持久化存储 key "ctecsfw_tokens"（Quantumult X 等不支持参数的客户端可用
 *    BoxJs 或一次性脚本写入；旧 key "po0fw_tokens" 仍会读取，便于平滑迁移）
 * 3. 下面的 INLINE_TOKENS 常量（自己维护脚本副本时直接填这里）
 */

// 已按你的需求预填。公开仓库里请清空这一行改用模块参数，
// 否则 token 会随代码一起公开。
// 不写 @槽位 = FIFO 模式。想固定槽位（永不被淘汰）就改成 ctecsfw_xxx@1
var INLINE_TOKENS = "ctecsfw_qeyaALhbDTanr6ZkN_o0IYR6m1pl_YRpE94SewQWwc8@0";

// 新服务商（鹅云 / 腾讯云 ECS 防火墙插件）
var API_BASE = "https://www.guguyun.com/cany_tencentecs/firewall/whitelist?token=";
// 旧服务商（迁移前的 124.221.69.228），保留但当前协议已不兼容，仅作记录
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
// 服务端对重复 IP 幂等（action=exists、changed=0、不推进 FIFO 淘汰队列），
// 移动网络下重试同一次 GET 加白请求不会重复占坑，因此可安全重试。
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

// 把全角符号归一化成半角，并去掉首尾空白/引号。
// Surge/Stash 的设置表单里用户会手输 token，中文输入法很容易打出
// 全角 = ／ 全角逗号，或粘贴时带空格，不归一化会静默解析失败。
function normalizeArgText(s) {
  var t = String(s == null ? "" : s);
  t = t.replace(/[＝]/g, "=").replace(/[，、；]/g, ",").replace(/[｜]/g, "|");
  t = t.replace(/[\u200b-\u200d\ufeff]/g, ""); // 零宽字符（复制粘贴常见）
  t = t.replace(/^\s+|\s+$/g, "");
  if (/^["'].*["']$/.test(t)) t = t.slice(1, -1).replace(/^\s+|\s+$/g, "");
  return t;
}

function getArgumentTokens() {
  if (typeof $argument === "undefined" || $argument === null) return "";
  // Loon 插件 argument=[{tokens}] 会注入对象形态
  if (typeof $argument === "object") return String($argument.tokens || "");
  if (typeof $argument !== "string") return "";

  var arg = normalizeArgText($argument);
  if (!arg) return "";

  // Loon 也可能注入 JSON 字符串
  if (arg.charAt(0) === "{") {
    try {
      return String(JSON.parse(arg).tokens || "");
    } catch (e) {}
  }

  // Surge/Stash 风格 tokens=xxx，可能带 & 分隔的其它参数
  // 注意：这里不校验前缀 —— 没带 ctecsfw_ 也要交给下游报"token 格式不对"，
  // 而不是在这一层静默丢弃，否则用户只会看到"未配置 token"，不知道该改哪。
  var pairs = arg.split("&");
  for (var i = 0; i < pairs.length; i++) {
    var idx = pairs[i].indexOf("=");
    if (idx > 0) {
      var key = pairs[i].slice(0, idx).replace(/^\s+|\s+$/g, "");
      if (key === "tokens" || key === "token") {
        var val = pairs[i].slice(idx + 1).replace(/^\s+|\s+$/g, "");
        return safeDecodeURIComponent(val);
      }
    }
  }

  // 直接把整串当 token 填的兜底（如 argument=ctecsfw_... 或 Loon 的裸填）
  return arg;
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
      // 槽位两种写法都支持：
      //   ctecsfw_xxx@1     —— 与面板分享链接一致，但行里出现 @
      //   ctecsfw_xxx#1     —— 备用写法：某些客户端（如 Shadowrocket）把 @ 当特殊语法，
      //                        会截断 URL 或吞掉后面的参数，用 # 可完全避开 @
      var sep = s.indexOf("@");
      if (sep === -1) sep = s.indexOf("#");
      if (sep === -1) return { token: s, slot: null, invalidError: null };
      var tok = s.slice(0, sep);
      var slotRaw = s.slice(sep + 1);
      if (!/^\d+$/.test(slotRaw)) {
        return {
          token: tok,
          slot: null,
          invalidError: "槽位号 '" + s.charAt(sep) + slotRaw + "' 无效（须为数字，如 @0 或 #0）",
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

// 新面板 entry_policy=single_ip、prefix_length=32：加白的是单个 IP（/32），
// 不是 /24 网段。所以这里必须精确比较 —— 旧版的 sameC24() 会把同 C 段的
// 不同 IP 当成"已加白"，在新服务商上会误报成功。
function normIp(s) {
  var t = String(s || "").replace(/^\s+|\s+$/g, "");
  if (t.slice(-3) === "/32") t = t.slice(0, -3);
  return t;
}

function sameIp(a, b) {
  var x = normIp(a);
  var y = normIp(b);
  return x !== "" && x === y;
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

// token 是 query 参数；固定槽位写成 token 的一部分（<TOKEN>@N），
// 不是 ?slot=N —— 后者会被服务端忽略（实测）。
function buildUrl(token, slot) {
  var full = slot !== null && slot !== undefined && slot !== "" ? token + "@" + slot : token;
  return currentApiBase() + encodeURIComponent(full);
}

// 服务端对已加白的 IP 幂等（action=exists、changed=0、不推进淘汰队列），
// 所以每次无脑请求即可，不需要先查再写。
var ACTION_LABEL = {
  exists: "已存在，无需变更",
  slot_move: "已迁移到固定槽位",
  added: "已新增",
  replaced: "已替换最旧条目",
};

function apiCall(token, slot) {
  var opts = {
    url: buildUrl(token, slot),
    headers: { Accept: "application/json" },
  };
  if (REQUEST_TIMEOUT !== null) opts.timeout = REQUEST_TIMEOUT;

  return httpRequest("GET", opts).then(function (r) {
    if (r.error) return { error: r.error };

    var rawBody = String(r.body || "");
    var body = null;
    try {
      body = JSON.parse(rawBody);
    } catch (e) {}

    // POST / 拼错路径时服务端回 404 整页 HTML，不能直接塞进通知
    if (/^\s*</.test(rawBody)) {
      return {
        error: "返回 HTML 而非 JSON（多为路径或方法错误，本接口须用 GET）",
      };
    }
    if (!body || typeof body !== "object") {
      return { error: "响应异常: " + rawBody.slice(0, 80) };
    }

    // ⚠️ 关键：新面板失败时 HTTP 状态也是 200，真结果在 body.status 里
    var code = typeof body.status === "number" ? body.status : r.status;
    if (code && (code < 200 || code >= 300)) {
      var msg = body.msg || body.message || "请求被拒绝";
      // 槽位号越界 / token 不存在都会落到这里，文案相同，所以提示里带上排查方向
      if (String(msg).indexOf("分享链接无效") >= 0) {
        msg = msg + "（检查 token 是否正确、槽位号是否越界）";
      }
      var retrySuffix = r.retried ? "（已重试 " + r.retried + " 次）" : "";
      return { error: "HTTP " + code + ": " + msg + retrySuffix };
    }

    var d = body.data && typeof body.data === "object" ? body.data : {};
    // cidr 是本次加白结果；matched_cidr 是服务端匹配到的既有条目
    var cidr = d.cidr || "";
    return {
      applied: cidr !== "",
      currentIp: cidr,
      matchedIp: d.matched_cidr || "",
      action: d.action || "",
      actionLabel: ACTION_LABEL[d.action] || d.action || "-",
      // 注意：mode/slot 只反映 token 解析结果，可能是上一次调用残留的固定模式，
      // 不作为展示依据；真正可信的是 matched_slot。
      mode: d.mode || "",
      matchedSlot: d.matched_slot === undefined ? null : d.matched_slot,
      slot: slot,
      changed: d.changed,
      removed: d.removed_cidr || "",
      prefix: d.prefix_length,
      msg: body.msg || "",
    };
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
    if (hist[i].src === "cell" && sameIp(hist[i].ip, ip)) return true;
  }
  return false;
}

// 每 token 一行：不含 token，只含加白结果 / 槽位 / 动作；蜂窝写的 IP 标 📶
function describe(index, ctx) {
  var st = ctx.st;
  var pin =
    ctx.slot !== null && ctx.slot !== undefined && ctx.slot !== "" ? " 📌" + ctx.slot : "";
  var head = "#" + (index + 1) + pin + " ";
  if (st.error) return head + "❌ " + st.error;
  if (!st.applied) return head + "❌ 加白未生效（服务端未返回 cidr）";

  var hist = readHistory(ctx.kvHist);
  var line = normIp(st.currentIp);
  if (isCellIpInHistory(hist, st.currentIp)) line += " 📶";

  // prefix=32 时标明是单 IP 加白，避免误以为加了整个 C 段
  var scope = st.prefix === 32 ? "（单 IP）" : "";
  // 注意：mode/slot/matched_slot 只在 action=exists 时可信（都等于当前槽位）；
  // 一旦发生 slot_move，slot 是目标槽位、matched_slot 是旧槽位，
  // 且服务端会缓存固定模式，后续无槽位请求也可能回显旧的槽位号。
  // 所以展示槽位统一用「本次请求传入的槽位」，不用回显值，避免误导。
  var wantSlot = ctx.slot !== null && ctx.slot !== undefined && ctx.slot !== "" ? ctx.slot : null;
  var slotText = wantSlot !== null ? " · 槽位 " + wantSlot : " · FIFO";
  var tail = " · " + st.actionLabel;
  if (st.changed) tail += " changed=" + st.changed;
  if (st.removed) tail += " · 淘汰 " + normIp(st.removed);

  return head + "✅ " + line + scope + slotText + tail;
}

// 读 token 的来源优先级：模块参数 > 存储 key > INLINE_TOKENS。
// 注意：模块参数一旦**填了内容**就以它为准，即使其中没有一个合法 token，
// 也不再回退 —— 否则用户把 token 填错时，脚本会悄悄用脚本内联的值继续工作，
// 表面"正常"但加白的是别人的 token，极难排查。
function loadTokens() {
  var argRaw = getArgumentTokens();
  if (argRaw) return { tokens: parseTokenEntries(argRaw), source: "argument" };

  var stored = storeRead(TOKENS_KEY) || storeRead(LEGACY_TOKENS_KEY) || "";
  if (stored) return { tokens: parseTokenEntries(stored), source: "store" };

  return { tokens: parseTokenEntries(INLINE_TOKENS || ""), source: "inline" };
}

(function main() {
  try {
    var loaded = loadTokens();
    var tokens = loaded.tokens;

    if (tokens.length === 0) {
      // 区分"完全没填"和"填了但格式不对"，否则用户看到"未配置"会以为自己没填
      var hintBody;
      if (loaded.source === "argument") {
        hintBody =
          "模块参数里的 token 不含 " +
          TOKEN_PREFIXES.join(" / ") +
          " 前缀，无法识别。收到的参数：" +
          getArgumentTokens().slice(0, 40) +
          "\n正确格式：tokens=ctecsfw_xxxxxxxx@1";
      } else if (loaded.source === "store") {
        hintBody = "存储 key " + TOKENS_KEY + " 的内容不含合法 token，请检查或清空后改用模块参数。";
      } else {
        hintBody =
          "没有任何 token 来源。请在模块参数填入：\n  tokens=ctecsfw_xxxxxxxx@1\n" +
          "（@1 是固定槽位，可省略；多台设备用 | 分隔）";
      }
      notify("po0 防火墙加白", "未配置 token", hintBody);
      finish("po0 加白：未配置 token", hintBody, false);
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
          if (st.currentIp) exitIp = normIp(st.currentIp);
          lines.push(describe(i, results[i]));

          // 状态键加入 action，这样"已存在→迁移槽位"这类变化也能触发通知
          var slotKey =
            results[i].slot !== null && results[i].slot !== undefined ? String(results[i].slot) : "-";
          var state =
            (st.currentIp || "?") + "|" + (st.applied ? "1" : "0") + "|" + slotKey + "|" + (st.action || "-");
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
