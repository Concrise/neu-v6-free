import test from "node:test";
import assert from "node:assert/strict";
import { applyImport, fingerprint, mapSelections, planImport, readClashVerge, readFlClash } from "./import.js";

// 全部是虚构数据：文档专用地址、example.com
const clashYaml = (nodes) => "proxies:\n" + nodes.map((n) =>
  `  - {name: "${n[0]}", type: ${n[1]}, server: ${n[2]}, port: 443, password: demo${n[1] === "trojan" ? ", sni: example.com" : ""}}`).join("\n") + "\n";

const cvr = {
  index: `# Profiles Config for Clash Verge
current: R1
items:
  - {uid: R1, type: remote, name: 机场 A, file: R1.yaml, url: "https://sub.example.com/a?token=demo", updated: 1765000000,
     extra: {upload: 1, download: 2, total: 1000, expire: 1800000000}, selected: [{name: 节点选择, now: 香港 01}]}
  - {uid: R2, type: remote, name: 加密地址, file: R2.yaml, url: "ENC:abcdef"}
  - {uid: L1, type: local, name: 本地, file: L1.yaml}
  - {uid: m1, type: merge, name: 覆写, file: m1.yaml}
  - {uid: s1, type: script, name: 脚本, file: s1.js}
`,
  files: {
    "R1.yaml": clashYaml([["香港 01", "trojan", "192.0.2.1"], ["剩余流量：10G", "trojan", "192.0.2.9"]]),
    "R2.yaml": clashYaml([["日本 01", "trojan", "192.0.2.2"]]),
    "L1.yaml": clashYaml([["自建", "hysteria2", "192.0.2.3"], ["不支持", "snell", "192.0.2.4"]]),
  },
};

test("Clash Verge Rev：订阅带地址，读不到地址的和本地配置按节点导入，增强配置只计数", () => {
  const r = readClashVerge(cvr);
  assert.deepEqual(r.skipped, ["merge", "script"]);
  const [a, enc, local] = r.sources;
  assert.equal(a.url, "https://sub.example.com/a?token=demo");
  assert.ok(a.current);
  assert.deepEqual(a.userinfo, { upload: 1, download: 2, total: 1000, expire: 1800000000 });
  assert.equal(a.selected["节点选择"], "香港 01");
  assert.equal(a.updated, new Date(1765000000 * 1000).toISOString());
  assert.equal(enc.url, null);
  assert.ok(enc.lostUrl);
  assert.equal(local.proxies.length, 2);
  assert.equal(readClashVerge({ index: "items: [" }).sources.length, 0);
});

test("FlClash：数据库的行带地址；没有数据库时文件当节点快照", () => {
  const rows = [
    { id: 101, label: "机场 B", url: "https://sub.example.com/b", last_update_date: 1765000000,
      subscription_info: JSON.stringify({ upload: 0, download: 5, total: 100, expire: 0 }), selected_map: JSON.stringify({ 代理: "美国 01" }) },
    { id: 102, label: "缺文件", url: "https://sub.example.com/c" },
  ];
  const r = readFlClash({ rows, files: { "101.yaml": clashYaml([["美国 01", "trojan", "192.0.2.5"]]) }, current: 101 });
  assert.equal(r.sources[0].url, "https://sub.example.com/b");
  assert.ok(r.sources[0].current);
  assert.deepEqual(r.sources[0].userinfo, { download: 5, total: 100 });
  assert.equal(r.sources[0].selected["代理"], "美国 01");
  assert.equal(r.sources[1].error, "缺少配置文件");
  const old = readFlClash({ files: { "7.yaml": clashYaml([["旧节点", "trojan", "192.0.2.6"]]) } });
  assert.equal(old.sources[0].url, null);
  assert.equal(old.sources[0].proxies.length, 1);
});

test("导入计划：订阅按地址去重，节点按内容去重，同名不同节点改名，不支持的不导入", () => {
  const profile = {
    subscriptions: [{ id: "x", name: "机场 A", url: "https://sub.example.com/other", proxies: [] }],
    nodes: [{ name: "自建", type: "hysteria2", server: "192.0.2.30", port: 443, password: "demo" },
      { name: "日本 01 别名", type: "trojan", server: "192.0.2.2", port: 443, password: "demo", sni: "example.com" }],
  };
  const { sources } = readClashVerge(cvr);
  const plan = planImport(profile, sources);
  assert.equal(plan.subscriptions.length, 1);
  assert.equal(plan.subscriptions[0].name, "机场 A 2", "同名订阅改名，分组不撞");
  const enc = plan.items.find((i) => i.key === "cvr:R2");
  assert.equal(enc.status, "exists", "地址读不到的订阅，节点已有就不重复");
  assert.equal(enc.dups, 1);
  const local = plan.items.find((i) => i.key === "cvr:L1");
  assert.equal(local.renamed, 1);
  assert.equal(local.unsupported, 1);
  assert.deepEqual(plan.nodes.map((n) => n.name), ["自建 · Clash Verge Rev"]);

  const before = JSON.stringify(profile);
  assert.equal(JSON.stringify(profile), before, "计划不改设置");
  applyImport(profile, plan, () => "id1");
  assert.equal(profile.subscriptions.length, 2);
  assert.equal(profile.subscriptions[1].id, "id1");
  assert.equal(profile.nodes.length, 3);

  const again = planImport(profile, sources);
  assert.equal(again.subscriptions.length + again.nodes.length, 0, "重复导入不增加任何东西");
  assert.ok(again.items.every((i) => i.status === "exists"));
});

test("只导入选中的来源；同一节点不同名字视为重复", () => {
  const { sources } = readClashVerge(cvr);
  const plan = planImport({ subscriptions: [], nodes: [] }, sources, ["cvr:L1"]);
  assert.equal(plan.subscriptions.length, 0);
  assert.equal(plan.nodes.length, 1);
  const a = { name: "甲", type: "trojan", server: "192.0.2.1", port: 443, password: "demo" };
  assert.equal(fingerprint(a), fingerprint({ ...a, name: "乙", _sub: "x" }));
  assert.notEqual(fingerprint(a), fingerprint({ ...a, port: 8443 }));
});

test("分组选择：按名字对应，只用配置里真有的成员，选的是分组时用订阅自己的分组", () => {
  const config = { outbounds: [
    { type: "selector", tag: "国外网站", outbounds: ["📦 机场 A", "香港 01", "日本 01"] },
    { type: "selector", tag: "🤖 AI", outbounds: ["国外网站", "📦 机场 A", "日本 01"] },
    { type: "selector", tag: "📺 YouTube", outbounds: ["国外网站", "直连 v6"] },
  ] };
  const sel = { "🚀 节点选择": "香港 01", "🤖 OpenAI": "日本 01", "📹 YouTube": "♻️ 自动选择", "🍎 Apple": "DIRECT", "Proxy": "日本 01" };
  assert.deepEqual(mapSelections(sel, config, "📦 机场 A"), { "国外网站": "香港 01", "🤖 AI": "日本 01" });
  assert.deepEqual(mapSelections({ "节点选择": "🇭🇰 香港节点" }, config, "📦 机场 A"), { "国外网站": "📦 机场 A" });
  assert.deepEqual(mapSelections({ "节点选择": "不存在" }, config, null), {});
  const tunnel = { outbounds: [{ type: "selector", tag: "国外网站", outbounds: ["📦 机场 A", "日本 01（直连 v4）", "日本 01（经服务器）"] }] };
  assert.deepEqual(mapSelections({ "节点选择": "日本 01" }, tunnel, "📦 机场 A"), { "国外网站": "日本 01（经服务器）" }, "自有服务器模式优先经服务器");
});
