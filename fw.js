/*
 * po0 写入令牌 + 立即加白（一次性运行）
 *
 * ── 怎么用 ────────────────────────────────────────────────
 * 做法：新建一个「模块」，把本文件整段贴进去保存 → 启用 → 等待通知。
 *
 * 本脚本会做两件事：
 *   1. 把 token 存进 key "ctecsfw_tokens"（主脚本之后每 10 分钟读它）
 *   2. 当场调用一次加白接口，立刻看到结果
 *
 * 看到「✅ 加白成功」的通知后，就可以删掉这个模块了。
 * ─────────────────────────────────────────────────────────
 */

// ↓↓↓ 你的 token。不写 @ = FIFO；想固定槽位就写成 ctecsfw_xxx@1 ↓↓↓
var TOKEN = "ctecsfw_qeyaALhbDTanr6ZkN_o0IYR6m1pl_YRpE94SewQWwc8";

var KEY = "ctecsfw_tokens";
var API_BASE = "https://www.guguyun.com/cany_tencentecs/firewall/whitelist?token=";

var isQX = typeof $task !== "undefined";

function send(title, body) {
  try {
    if (isQX) $notify("po0 加白", title, body);
    else if (typeof $notification !== "undefined") $notification.post("po0 加白", title, body);
  } catch (e) {}
}

(function main() {
  try {
    if (!TOKEN || TOKEN.indexOf("ctecsfw_") !== 0) {
      send("❌ 令牌格式不对", "必须是 ctecsfw_ 开头，当前值：" + TOKEN);
      return;
    }

    // ── 1. 写入持久化存储 ──
    var saved = false;
    if (isQX) {
      $prefs.setValueForKey(TOKEN, KEY);
      saved = $prefs.valueForKey(KEY) === TOKEN;
    } else if (typeof $persistentStore !== "undefined") {
      $persistentStore.write(TOKEN, KEY);
      saved = $persistentStore.read(KEY) === TOKEN;
    }

    // ── 2. 立即加白 ──
    var url = API_BASE + encodeURIComponent(TOKEN);
    var cb = function (err, resp, body) {
      var text = String(body || "");
      var msg = "存储：" + (saved ? "✅ 已写入" : "❌ 写入失败");

      if (err) {
        send("❌ 请求失败", msg + "\n" + String(err));
        return;
      }

      var json = null;
      try {
        json = JSON.parse(text);
      } catch (e) {}

      if (!json) {
        send("❌ 返回异常", msg + "\n" + text.slice(0, 120));
        return;
      }

      var d = json.data || {};
      if (json.status === 200 && d.cidr) {
        send(
          "✅ 加白成功",
          msg +
            "\nIP：" + d.cidr +
            "\n模式：" + (d.mode || "-") +
            "\n动作：" + (d.action || "-")
        );
      } else {
        send("❌ 加白失败", msg + "\n" + (json.msg || text.slice(0, 120)));
      }
    };

    if (isQX) {
      $task.fetch({ url: url, method: "GET" }).then(
        function (r) { cb(null, r, r.body); },
        function (e) { cb((e && e.error) || e, null, null); }
      );
    } else if (typeof $httpClient !== "undefined") {
      $httpClient.get({ url: url, timeout: 30 }, cb);
    } else {
      send("❌ 环境不支持", "请在 Shadowrocket / Surge / Loon 内运行");
    }
  } catch (e) {
    send("❌ 脚本异常", String((e && e.message) || e));
  }
})();
