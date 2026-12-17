// 面板设置（profile.json）→ 配置；下载到的订阅 → 更新订阅。面板（浏览器）和本地助手（goja）共用这一份，
// 两边生成的配置必须一致。不做网络和文件操作。
import { build, DEFAULTS, ruleSetRefs, rsTag, ruleSetUrl } from "./build.js";
import { collectProxies, parseSubscription, parseUserinfo } from "./subscription.js";
import { convert } from "./convert.js";
import { VIA, V4SUF } from "./groups.js";

// 不保存密码。订阅 id 限定来源，同名节点按地址区分，改名后优先寻找原来的端点。
const endpoint = (p) => JSON.stringify([p.outbound?.type || p.type, p.server, String(p.port)]);
export function nodeCatalog(profile) {
  const entries = [];
  const proxies = collectProxies(profile, (node, sub, name) => {
    const label = profile.settings?.display_names?.[name] ?? name;
    entries.push({ node, sub, label });
  });
  return { entries, proxies };
}

export function selectionRefs(profile, choices, subId) {
  const { entries } = nodeCatalog(profile);
  const refs = {};
  for (const [group, value] of Object.entries(choices)) {
    const found = entries.find(({ sub, label }) => (sub?.id ?? null) === (subId ?? null)
      && [label, label + VIA, label + V4SUF].includes(value));
    if (found || subId) refs[group] = { value, source: subId ?? null, ...(found ? { name: found.node.name, endpoint: endpoint(found.node) } : {}) };
  }
  return refs;
}

function resolveDefaults(profile, entries) {
  const gd = { ...profile.settings?.group_defaults };
  for (const [group, ref] of Object.entries(profile.selection_refs || {})) {
    if (gd[group] !== ref.value) continue; // 高级设置中手动改过
    const sub = ref.source && profile.subscriptions?.find((s) => s.id === ref.source && s.enabled !== false);
    const source = entries.filter((e) => (e.sub?.id ?? null) === ref.source);
    const same = source.filter((e) => endpoint(e.node) === ref.endpoint);
    const found = same.find((e) => e.node.name === ref.name) || (same.length === 1 && same[0])
      || (ref.name && source.find((e) => e.node.name === ref.name));
    if (found) gd[group] = found.label;
    else if (sub && sub.group !== false) gd[group] = "📦 " + sub.name;
    else delete gd[group];
  }
  return gd;
}

// 和这次安装绑定、面板不该改的设置：以助手给的 defaults 为准，覆盖 profile 里的同名项
export const FORCED = ["clash_api", "clash_api_secret", "panel_dir", "rules_dir", "windows_panel_dir", "windows_rules_dir", "traffic_port"];

const pick = (o, ks) => Object.fromEntries(ks.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

/** 设置 + 安装参数（助手 GET /profile 的 defaults）→ { config, panel, warnings, rule_sets } */
export function generate(profile, defaults) {
  const settings = { ...pick(defaults, ["listen", "main_port"]), ...profile?.settings, ...pick(defaults, FORCED) };
  const { entries, proxies } = nodeCatalog(profile || {});
  settings.group_defaults = resolveDefaults(profile || {}, entries);
  const { config, panel, warnings } = build(settings, proxies, defaults.platform, true);
  const selections = {};
  for (const g of config.outbounds) {
    if (g.type === "selector" && Object.hasOwn(profile?.select_once || {}, g.tag) && settings.group_defaults[g.tag]) selections[g.tag] = g.default;
  }
  const base = settings.rule_set_base || DEFAULTS.rule_set_base;
  const rule_sets = Object.fromEntries(ruleSetRefs(defaults.platform, settings).map((r) => [rsTag(r), ruleSetUrl(base, r)]));
  return { config, panel, warnings, rule_sets, selections };
}

export const hostOf = (u) => { try { return new URL(u).hostname; } catch { return "订阅"; } };

export function dispositionName(d) {
  const m = d && (d.match(/filename\*=UTF-8''([^;]+)/i) || d.match(/filename="?([^";]+)"?/i));
  try { return m ? decodeURIComponent(m[1]).replace(/\.(ya?ml|txt|json|conf)$/i, "").trim() : ""; } catch { return ""; }
}

// Go 对 JSON 对象按键排序，浏览器保留输入顺序。数组顺序则影响节点和默认出口。
const comparable = (nodes) => JSON.stringify(nodes, (_, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);

export function usableNode(p) {
  const o = convert(p);
  if (!o || typeof o.server !== "string" || !o.server.trim() || !Number.isInteger(o.server_port)
    || o.server_port < 1 || o.server_port > 65535) return false;
  if (["vless", "vmess", "tuic"].includes(o.type) && !o.uuid) return false;
  if (["trojan", "shadowsocks", "hysteria2", "anytls"].includes(o.type) && !o.password) return false;
  return o.type !== "shadowsocks" || !!o.method;
}

/**
 * 下载结果（助手 /fetch 的回答：text、userinfo、disposition）写回订阅 s；返回节点有没有变。
 * 没有节点时抛错，s 保持原样：订阅暂时坏了也不丢掉能用的旧节点。
 */
export function updateSubscription(s, r, now = new Date(), profile = {}) {
  const parsed = parseSubscription(r.text);
  if (!parsed.proxies.length) throw new Error(parsed.errors[0] || "订阅里没有节点");
  const candidate = { ...s, enabled: true, proxies: parsed.proxies.filter((p) => p && typeof p === "object") };
  const settings = profile.settings || {};
  const exclude = settings.exclude_nodes_regex && new RegExp(settings.exclude_nodes_regex);
  const visible = collectProxies({ subscriptions: [candidate] }).filter((p) => {
    const own = settings.entry_servers?.[p.server];
    return !(exclude && exclude.test(p.name)) && (!own || (settings.entry_enabled !== false && own.landing));
  });
  if (!visible.some(usableNode)) throw new Error("没有可用节点，请检查协议和排除规则");
  if (visible.some((p) => convert(p) && !usableNode(p))) throw new Error("节点参数不完整，请检查订阅");
  const changed = comparable(s.proxies || []) !== comparable(candidate.proxies);
  Object.assign(s, { proxies: candidate.proxies, format: parsed.format, updated: now.toISOString(), error: null,
    userinfo: parseUserinfo(r.userinfo), skipped: parsed.proxies.filter((p) => !convert(p)).length });
  delete s.tried;
  if (!s.name) s.name = dispositionName(r.disposition) || hostOf(s.url);
  return changed;
}

// 订阅自动更新的间隔（小时），0 = 关闭
export const DEFAULT_SUB_HOURS = 12;
export const subHours = (profile) => {
  const h = Number(profile?.sub_update_hours ?? DEFAULT_SUB_HOURS);
  return Number.isFinite(h) && h > 0 ? h : 0;
};

/** 到时间该更新的订阅：启用、有地址、距上次成功更新超过间隔；上次失败的至少隔 1 小时再试 */
export function dueSubscriptions(profile, now = new Date()) {
  const h = subHours(profile);
  if (!h) return [];
  const age = (iso) => { const t = Date.parse(iso || ""); return isNaN(t) ? Infinity : now - t; };
  return (profile.subscriptions || []).filter((s) => s.enabled !== false && /^https?:\/\//i.test(s.url || "")
    && age(s.updated) >= h * 3600e3 && age(s.tried) >= 3600e3);
}

/**
 * 助手后台下载完，把结果并进当前设置（原地修改）：results = [{ id, url, ok, r?, error? }]。
 * 按 id（没有就按地址）找订阅，期间被删掉的跳过。失败只记原因和时间，旧节点照用。节点有变化时标记待应用。
 * 返回有变化的订阅名。
 */
export function mergeFetched(profile, results, now = new Date()) {
  const names = [];
  for (const x of results) {
    const s = (profile.subscriptions || []).find((y) => (x.id && y.id === x.id) || (!x.id && y.url === x.url));
    if (!s || s.url !== x.url || s.enabled === false || !subHours(profile)) continue;
    try {
      if (!x.ok) throw new Error(x.error || "下载失败");
      if (updateSubscription(s, x.r, now, profile)) names.push(s.name);
    } catch (e) {
      s.error = e.message;
      s.tried = now.toISOString();
    }
  }
  if (names.length) profile.pending = true;
  return names;
}

// ---------- 设置格式与升级 ----------
export const PROFILE_VERSION = 2;

/** 旧格式升级（原地修改），返回有没有改。v2：每个订阅都有 id，后台更新按 id 对回订阅 */
export function migrate(p, newId = () => Math.random().toString(36).slice(2, 10)) {
  if (!p || typeof p !== "object") return false;
  if ((Number(p.version) || 1) >= PROFILE_VERSION) return false;
  for (const s of p.subscriptions || []) if (!s.id) s.id = newId();
  p.version = PROFILE_VERSION;
  return true;
}

/** 要不要重新生成配置：有待应用的改动，或者上次生成用的是别的版本（升级后生成器变了，旧配置用不上新规则） */
export const needsApply = (p, version) => !!p && (p.pending === true || (!!version && p.generated_with !== version));
