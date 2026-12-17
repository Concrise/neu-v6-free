import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const page = read("panel/index.html");
const script = page.split("<script>")[1].split("refreshIfStale();")[0];

test("安装包包含面板和助手加载的全部模块", () => {
  const files = JSON.parse(read("cli.js").match(/const PANEL_LIB = (\[.*?\]);/)[1]);
  const panel = JSON.parse(page.match(/const LIB_FILES = (\[.*?\]);/)[1]);
  const helper = read("helper/jslib.go").match(/jsLibOrder = \[\]string\{([^}]+)\}/)[1];
  for (const name of [...panel, ...JSON.parse("[" + helper + "]"), ...Array.from(page.matchAll(/import\("\.\/lib\/([^"]+)"\)/g), (m) => m[1])]) {
    assert.ok(files.includes(name), name);
    assert.ok(read("lib/" + name).length);
  }
});

test("打包拒绝个人配置和混有旧文件的输出目录", () => {
  for (const [args, msg] of [[["-c", "missing.yaml"], /个人设置/], [["-o", "."], /发布目录非空/]]) {
    const r = spawnSync(process.execPath, ["cli.js", "--package", ...args], { encoding: "utf8", cwd: new URL("../", import.meta.url) });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, msg);
  }
});

function runPanel(code, env = {}) {
  return runInNewContext(script + "\nHB = location.origin; secret = 'demo';\n(async () => {" + code + "})()",
    { location: { origin: "http://127.0.0.1:9091", hash: "" }, window: {}, structuredClone, ...env });
}

test("冲突、暂停和等待桌面会话时不向内核端口发送密钥", async () => {
  let requests = 0;
  for (const h of [{ conflict: {} }, { safe_mode: {} }, { waiting_for_app: true }, { singbox: false }]) {
    await assert.rejects(runPanel('helper = h; await api("/proxies");', {
      h: { ok: true, singbox: true, ...h }, fetch: () => requests++,
    }), /内核未运行/);
  }
  assert.equal(requests, 0);
});

test("连续保存按快照顺序递增版本，应用期间的新修改保持待应用", async () => {
  const sent = [];
  const pending = await runPanel(`
    client = { profile: { rev: 2, pending: true, value: 1 } };
    const first = saveProfile();
    prof().value = 2;
    await Promise.all([first, saveProfile()]);
    neuLib = { generate: () => ({}) };
    helperApi = async () => {
      prof().value = 3;
      await saveProfile();
      return { pending: true };
    };
    await applyClient();
    return prof().pending;
  `, { fetch: async (_, opt) => {
    const body = JSON.parse(opt.body);
    sent.push([body.rev, body.value]);
    return { ok: true, json: async () => ({ rev: body.rev + 1 }) };
  } });
  assert.deepEqual(sent, [[2, 1], [3, 2], [4, 3]]);
  assert.equal(pending, true);
});
