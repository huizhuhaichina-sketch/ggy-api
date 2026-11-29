const API_BASE = "https://www.guguyun.com/cany_tencentecs/firewall/";
const TOKEN_RAW = "ctecsfw_qeyaALhbDTanr6ZkN_o0IYR6m1pl_YRpE94SewQWwc8@1";

function notify(title, body) {
  $notification.post(title, "", body);
}

function httpRequest(url) {
  return new Promise((resolve) => {
    $httpClient.post({ url: url }, (err, resp, body) => {
      if (err) {
        resolve({ error: err });
      } else {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          resolve({ raw: body });
        }
      }
    });
  });
}

(async function main() {
  // 自动拆分 token 和 slot
  let [token, slot] = TOKEN_RAW.split("@");
  let url = API_BASE + "add?token=" + encodeURIComponent(token);
  if (slot !== undefined) {
    url += "&slot=" + slot;
  }

  const res = await httpRequest(url);
  if (res.status === 200) {
    notify("✅ guguyun防火墙加白成功", res.msg + " " + res.data.cidr);
  } else {
    notify("❌ guguyun加白失败", JSON.stringify(res));
  }
  $done();
})();
