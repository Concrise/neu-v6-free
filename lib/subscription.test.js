import test from "node:test";
import assert from "node:assert/strict";
import { parseLink } from "./subscription.js";

test("节点链接的端口照原文，80 端口不丢", () => {
  assert.equal(parseLink("vless://00000000-0000-0000-0000-000000000000@192.0.2.1:80?type=ws&path=%2F#a").port, 80);
  assert.equal(parseLink("trojan://demo@[2001:db8::1]:8443?sni=example.com#b").port, 8443);
  assert.equal(parseLink("trojan://demo@[2001:db8::1]:8443?sni=example.com#b").server, "2001:db8::1");
  assert.equal(parseLink("hy2://user:pass@192.0.2.2/?sni=example.com#c").port, 443);
  assert.equal(parseLink("hy2://user:pass@192.0.2.2/?sni=example.com#c").password, "user:pass");
});
