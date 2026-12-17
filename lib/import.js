// 从其他客户端导入订阅和节点。浏览器与 Node 共用，不做网络和文件操作：
// App（普通用户权限）读出其他客户端的原始文件交给面板，这里只解析、对比、合并。不改其他客户端的任何文件。
//
// 认得的来源：
//   Clash Verge Rev：profiles.yaml（items：remote 带订阅地址、local 只有节点）+ profiles/<uid>.yaml
//   FlClash：database.sqlite 的 profiles 表（App 读成行）+ profiles/<id>.yaml；旧版没有数据库时只有节点快照
// 合并、脚本、规则覆写等增强配置不迁移，只计数。
import yaml from "./js-yaml.mjs";
import { parseSubscription } from "./subscription.js";
import { convert } from "./convert.js";
import { ABROAD, SERVICE_GROUPS, V4SUF, VIA } from "./groups.js";

const isUrl = (u) => typeof u === "string" && /^https?:\/\/\S+$/i.test(u.trim());

// Unix 秒、毫秒或日期文本 → ISO；认不出返回 null
function toIso(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : /^\d+$/.test(String(v)) ? Number(v) : NaN;
  const d = Number.isFinite(n) ? new Date(n > 1e12 ? n : n * 1000) : new Date(String(v));
  return isNaN(d) ? null : d.toISOString();
}

function json(v) {
  if (v && typeof v === "object") return v;
  try { return v ? JSON.parse(v) : null; } catch { return null; }
}

function usage(o) {
  if (!o || typeof o !== "object") return null;
  const u = {};
  for (const k of ["upload", "download", "total", "expire"]) if (Number(o[k]) > 0) u[k] = Number(o[k]);
  return Object.keys(u).length ? u : null;
}

/** 一个配置文件 → 来源条目；文件缺失或认不出时给 error */
function source(base, text) {
  if (typeof text !== "string" || !text.trim()) return { ...base, proxies: [], format: "", error: "缺少配置文件" };
  const r = parseSubscription(text);
  return { ...base, proxies: r.proxies, format: r.format, error: r.proxies.length ? null : r.errors[0] || "没有节点" };
}

/**
 * Clash Verge Rev → { client, sources, skipped }。
 * raw = { index: profiles.yaml 原文, files: { "<file>": 原文 } }
 */
export function readClashVerge(raw) {
  const client = "Clash Verge Rev";
  let doc;
  try { doc = yaml.load(String(raw?.index ?? "")); } catch (e) { return { client, sources: [], skipped: [], error: "profiles.yaml 格式不正确" }; }
  const items = Array.isArray(doc?.items) ? doc.items : [];
  const sources = [], skipped = [];
  for (const it of items) {
    const type = String(it?.type ?? "");
    if (type !== "remote" && type !== "local") { skipped.push(type || "未知"); continue; }
    // 新版可能把地址加密存放：读不出 http(s) 地址时只按节点快照导入
    const url = type === "remote" && isUrl(it.url) ? it.url.trim() : null;
    sources.push(source({
      key: `cvr:${it.uid ?? sources.length}`, client, name: String(it.name || it.uid || "未命名"), url,
      lostUrl: type === "remote" && !url, current: doc.current != null && doc.current === it.uid,
      updated: toIso(it.updated), userinfo: usage(it.extra),
      selected: Object.fromEntries((Array.isArray(it.selected) ? it.selected : []).filter((s) => s?.name && s?.now).map((s) => [s.name, s.now])),
    }, raw?.files?.[it.file]));
  }
  return { client, sources, skipped };
}

/**
 * FlClash → { client, sources, skipped }。
 * raw = { rows: [profiles 表的行，列名照原样], files: { "<id>.yaml": 原文 }, current: 当前配置 id（可选） }
 * 没有 rows（旧版，或数据库读不了）时，files 里的每个配置当节点快照。
 */
export function readFlClash(raw) {
  const client = "FlClash";
  const rows = Array.isArray(raw?.rows) ? raw.rows : [];
  const files = raw?.files || {};
  const sources = [];
  if (rows.length) {
    for (const r of rows) {
      const id = String(r.id ?? "");
      const url = isUrl(r.url) ? r.url.trim() : null;
      sources.push(source({
        key: `flclash:${id}`, client, name: String(r.label || id || "未命名"), url, lostUrl: false,
        current: raw.current != null && String(raw.current) === id,
        updated: toIso(r.last_update_date), userinfo: usage(json(r.subscription_info)),
        selected: json(r.selected_map) || {},
      }, files[`${id}.yaml`]));
    }
  } else {
    for (const [f, text] of Object.entries(files)) {
      const id = f.replace(/\.ya?ml$/i, "");
      sources.push(source({ key: `flclash:${id}`, client, name: id, url: null, lostUrl: false, current: false, updated: null, userinfo: null, selected: {} }, text));
    }
  }
  return { client, sources, skipped: [] };
}

// 节点的「身份」：除名字外的全部字段，键排好序。同一节点在不同客户端里名字可能不同
const stable = (v) => Array.isArray(v) ? `[${v.map(stable).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",")}}`
  : JSON.stringify(v);
export function fingerprint(p) {
  const { name, _sub, ...rest } = p || {};
  if (rest.type === "_singbox" && rest.outbound) {
    const { tag, ...ob } = rest.outbound;
    return stable({ type: "_singbox", outbound: ob });
  }
  return stable(rest);
}

const sameUrl = (a, b) => String(a || "").trim() === String(b || "").trim();

/**
 * 对比现有设置，得出导入计划（不改 profile）。chosen：要导入的来源 key；不给就是全部能导入的。
 * 订阅按地址去重；没有地址的按节点导入：同一节点（除名字外全同）跳过，名字撞了但节点不同的改名「名字 · 客户端」。
 * 不支持的节点（协议、传输层）不导入，只计数。
 */
export function planImport(profile, sources, chosen) {
  const pick = chosen ? new Set(chosen) : null;
  const subs = profile?.subscriptions || [], nodes = profile?.nodes || [];
  const names = new Set(subs.map((s) => s.name));
  const nodeNames = new Set(nodes.map((n) => n.name));
  const known = new Set(nodes.map(fingerprint));
  const plan = { subscriptions: [], nodes: [], items: [] };
  for (const s of sources) {
    if (pick && !pick.has(s.key)) continue;
    const ok = s.proxies.filter((p) => convert(p));
    const unsupported = s.proxies.length - ok.length;
    if (s.url) {
      const dup = subs.find((x) => sameUrl(x.url, s.url)) || plan.subscriptions.find((x) => sameUrl(x.url, s.url));
      if (dup) { plan.items.push({ key: s.key, kind: "subscription", status: "exists", as: dup.name, nodes: s.proxies.length }); continue; }
      let name = s.name;
      for (let i = 2; names.has(name); i++) name = `${s.name} ${i}`;
      names.add(name);
      plan.subscriptions.push({ name, url: s.url, enabled: true, proxies: s.proxies, format: s.format, updated: s.updated || new Date().toISOString(),
        userinfo: s.userinfo, skipped: unsupported, error: s.proxies.length ? null : "导入时没有节点，更新订阅后可用", from: s.client });
      plan.items.push({ key: s.key, kind: "subscription", status: "new", as: name, nodes: s.proxies.length, unsupported });
      continue;
    }
    let added = 0, dups = 0, renamed = 0;
    for (const p of ok) {
      const fp = fingerprint(p);
      if (known.has(fp)) { dups++; continue; }
      known.add(fp);
      let name = String(p.name ?? "").trim() || `${p.type} ${p.server}:${p.port}`;
      if (nodeNames.has(name)) {
        const base = `${name} · ${s.client}`;
        name = base;
        for (let i = 2; nodeNames.has(name); i++) name = `${base} ${i}`;
        renamed++;
      }
      nodeNames.add(name);
      plan.nodes.push(p.type === "_singbox" ? { ...p, name, outbound: { ...p.outbound, tag: name } } : { ...p, name });
      added++;
    }
    plan.items.push({ key: s.key, kind: "nodes", status: added ? "new" : s.error ? "error" : "exists", nodes: added, dups, renamed, unsupported, error: s.error, lostUrl: s.lostUrl });
  }
  return plan;
}

/** 按计划合并进 profile（原地修改）。计划是对着当前 profile 算的，重复执行同一来源会被判为已有。newId：生成订阅 id */
export function applyImport(profile, plan, newId = () => Math.random().toString(36).slice(2, 10)) {
  profile.subscriptions ||= [];
  profile.nodes ||= [];
  for (const s of plan.subscriptions) profile.subscriptions.push({ id: newId(), ...s });
  profile.nodes.push(...plan.nodes);
  return { subscriptions: plan.subscriptions.length, nodes: plan.nodes.length };
}

// ---------- 分组选择 ----------
// 其他客户端里「分组 → 选中的节点」对应到这里的分组：按分组名里的关键词认。总开关（节点选择、Proxy 等）对应「国外网站」
const GROUP_WORDS = [
  ["ai", /openai|chatgpt|gpt|claude|gemini|copilot|\bai\b|人工智能/i],
  ["youtube", /youtube|油管/i],
  ["media", /netflix|奈飞|disney|spotify|流媒体|hbo|prime|hulu/i],
  ["telegram", /telegram|电报/i],
  ["fcm", /fcm|推送/i],
  ["google", /google|谷歌/i],
  ["github", /github/i],
  ["apple", /apple|苹果|icloud/i],
  ["microsoft", /microsoft|微软|onedrive/i],
  ["steam", /steam/i],
  ["social", /twitter|推特|facebook|instagram|tiktok|社交/i],
  ["games", /游戏|game/i],
  [null, /节点选择|选择节点|手动|proxy|代理|漏网|final|国外|global/i],
].map(([id, re]) => [id ? SERVICE_GROUPS.find((g) => g.id === id)?.name : ABROAD, re]).filter(([n]) => n);
const groupFor = (name) => GROUP_WORDS.find(([, re]) => re.test(name))?.[0] ?? null;

/**
 * 其他客户端的分组选择 → 这里的 { 分组: 出口 }。只用生成后的配置里真有的分组和成员：
 * 选的是节点且在这个分组里就用它；选的是那边的分组（自动选择、地区）就用这个订阅的「📦 订阅名」。
 */
export function mapSelections(selected, config, subGroup, sourceNames) {
  const members = new Map((config?.outbounds || []).filter((o) => o.type === "selector").map((o) => [o.tag, new Set(o.outbounds)]));
  const out = {};
  for (const [from, now] of Object.entries(selected || {})) {
    const target = groupFor(from);
    const m = target && members.get(target);
    if (!m || out[target] !== undefined) continue;
    // 自有服务器模式里节点分两条：「名字（经服务器）」免费在前，「名字（直连 v4）」计费在后
    const name = sourceNames ? sourceNames.get(now) : now;
    const hit = name && [name, name + VIA, name + V4SUF].find((n) => m.has(n));
    if (hit) out[target] = hit;
    else if (subGroup && m.has(subGroup)) out[target] = subGroup;
  }
  return out;
}
