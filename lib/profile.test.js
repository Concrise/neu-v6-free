import test from "node:test";
import assert from "node:assert/strict";
import { PROFILE_VERSION, dueSubscriptions, generate, mergeFetched, migrate, needsApply, updateSubscription } from "./profile.js";

const yaml = (...ns) => "proxies:\n" + ns.map((n) => `  - {name: ${n}, type: trojan, server: 192.0.2.1, port: 443, password: demo}\n`).join("");
const now = new Date("2026-12-15T12:00:00Z");

test("到时间的订阅：按间隔，停用、没地址、刚失败的不算，0 = 关闭", () => {
  const p = { subscriptions: [
    { id: "a", url: "https://sub.example.com/a", updated: "2026-12-15T00:00:00Z" },
    { id: "b", url: "https://sub.example.com/b", updated: "2026-12-15T06:00:00Z" },
    { id: "c", url: "https://sub.example.com/c", enabled: false },
    { id: "d", url: "https://sub.example.com/d", tried: "2026-12-15T11:30:00Z" },
    { id: "e" },
  ] };
  assert.deepEqual(dueSubscriptions(p, now).map((s) => s.id), ["a"]);
  assert.deepEqual(dueSubscriptions({ ...p, sub_update_hours: 6 }, now).map((s) => s.id), ["a", "b"]);
  assert.deepEqual(dueSubscriptions({ ...p, sub_update_hours: 0 }, now), []);
});

test("合并后台下载：有变化标记待应用；失败保留旧节点；期间删掉或改了地址的跳过", () => {
  const p = { subscriptions: [
    { id: "a", name: "A", url: "https://sub.example.com/a", proxies: [] },
    { id: "b", name: "B", url: "https://sub.example.com/b", proxies: [{ name: "旧", type: "trojan", server: "192.0.2.2", port: 443, password: "demo" }] },
    { id: "c", name: "C", url: "https://sub.example.com/new", proxies: [] },
  ] };
  const changed = mergeFetched(p, [
    { id: "a", url: "https://sub.example.com/a", ok: true, r: { text: yaml("新"), userinfo: "upload=1; download=2; total=3" } },
    { id: "b", url: "https://sub.example.com/b", ok: false, error: "服务器返回 503" },
    { id: "c", url: "https://sub.example.com/old", ok: true, r: { text: yaml("不该进来") } },
    { id: "x", url: "https://sub.example.com/x", ok: true, r: { text: yaml("x") } },
  ], now);
  assert.deepEqual(changed, ["A"]);
  assert.equal(p.pending, true);
  assert.equal(p.subscriptions[0].proxies[0].name, "新");
  assert.deepEqual(p.subscriptions[0].userinfo, { upload: 1, download: 2, total: 3 });
  assert.equal(p.subscriptions[1].proxies[0].name, "旧");
  assert.equal(p.subscriptions[1].error, "服务器返回 503");
  assert.equal(p.subscriptions[1].tried, now.toISOString());
  assert.equal(p.subscriptions[2].proxies.length, 0);
  const q = { subscriptions: [{ id: "a", url: "u", proxies: [] }] };
  assert.throws(() => updateSubscription(q.subscriptions[0], { text: "proxies: []\n" }));
  assert.equal(mergeFetched({ subscriptions: [] }, [], now).length, 0);
});

test("生成：安装参数覆盖设置里的同名项，给出规则集下载地址", () => {
  const d = { platform: "mac", clash_api: "127.0.0.1:9090", clash_api_secret: "demo", listen: "127.0.0.1", main_port: 10808,
    traffic_port: 9091, panel_dir: "/x/panel", rules_dir: "/x/rules" };
  const r = generate({ settings: { clash_api_secret: "改不了", main_port: 17890 }, subscriptions: [], nodes: [] }, d);
  assert.equal(r.config.experimental.clash_api.secret, "demo");
  assert.equal(r.config.inbounds.find((i) => i.tag === "main").listen_port, 17890);
  assert.ok(Object.values(r.rule_sets).every((u) => u.startsWith("https://")));
});

test("设置升级：补订阅 id、写版本；升级后需要重新生成", () => {
  const p = { version: 1, subscriptions: [{ url: "https://sub.example.com/a" }, { id: "b", url: "https://sub.example.com/b" }] };
  assert.equal(migrate(p, () => "new"), true);
  assert.deepEqual(p.subscriptions.map((s) => s.id), ["new", "b"]);
  assert.equal(p.version, PROFILE_VERSION);
  assert.equal(migrate(p), false);
  assert.equal(needsApply({ generated_with: "1.5.0" }, "1.5.0"), false);
  assert.equal(needsApply({ generated_with: "1.4.3" }, "1.5.0"), true);
  assert.equal(needsApply({}, "1.5.0"), true, "从没记录过版本（旧版生成的）也要重新生成一次");
  assert.equal(needsApply({ generated_with: "1.5.0", pending: true }, "1.5.0"), true);
  assert.equal(needsApply(null, "1.5.0"), false);
});
