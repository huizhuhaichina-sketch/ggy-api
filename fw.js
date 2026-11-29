/*
 * po0 写入令牌（一次性使用）
 *
 * 用法：Shadowrocket > 配置 > 模块 > 新建模块，把本文件内容整段贴进去保存，
 *       然后点该模块运行一次（或在「配置 > 编辑配置 > 脚本」里手动执行），
 *       看到「已保存」通知后即可删除本模块。
 *
 * 作用：把 token 写进 Shadowrocket 的持久化存储 key "ctecsfw_tokens"，
 *       主脚本 po0-firewall-whitelist.js 会自动读取。
 *
 * 为什么这样绕：Shadowrocket 的模块行里写 argument= 会导致逗号切分失效，
 * script-path 后面的内容会被整段当成文件名（jsDelivr 报 Couldn't find the
 * requested file /fw.js",timeout=60,argument=...）。所以模块行不放参数。
 */

// ↓↓↓ 把下面这一行的值换成你的 token（含 @槽位） ↓↓↓
var TOKEN = "ctecsfw_qeyaALhbDTanr6ZkN_o0IYR6m1pl_YRpE94SewQWwc8@1";

var KEY = "ctecsfw_tokens";

function done(t, c, ok) {
  if (typeof $task !== "undefined") {
    $notify("po0 写入令牌", t, c);
    $done();
  } else {
    $notification.post("po0 写入令牌", t, c);
    $done({ title: t, content: c, icon: ok ? "checkmark.circle" : "xmark.circle" });
  }
}

(function main() {
  try {
    if (!TOKEN || TOKEN.indexOf("ctecsfw_") !== 0) {
      done("令牌格式不对", "必须是 ctecsfw_ 开头，例如 ctecsfw_xxxx@1", false);
      return;
    }
    var ok = false;
    if (typeof $task !== "undefined") {
      $prefs.setValueForKey(TOKEN, KEY);
      ok = $prefs.valueForKey(KEY) === TOKEN;
    } else if (typeof $persistentStore !== "undefined") {
      ok = $persistentStore.write(TOKEN, KEY) === true;
      if (!ok) ok = $persistentStore.read(KEY) === TOKEN;
    }
    if (ok) {
      done("已保存", "key=" + KEY + "\n现在可以删除本模块，主脚本会每 10 分钟自动加白。", true);
    } else {
      done("写入失败", "请确认在 Shadowrocket 内运行本脚本，且已开启模块。", false);
    }
  } catch (e) {
    done("脚本异常", String((e && e.message) || e), false);
  }
})();
