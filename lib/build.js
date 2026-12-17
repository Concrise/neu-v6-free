// 生成 sing-box 配置（浏览器与 Node 共用，纯函数，不做任何网络/文件操作）。
//
// build(settings, proxies, platform) → { config, panel }
//   settings：合并后的用户设置（见 DEFAULTS 与 config.example.yaml）
//   proxies：mihomo 格式的节点列表（订阅里的 proxies + settings.nodes）
//   platform：mac / windows / android / ios
// 分组结构与命名见 groups.js 开头的说明。
import { convert } from "./convert.js";
import {
  ABROAD, AUTO, CN4, CN_EXTRA_SETS, D_DIRECT, D_V4, D_V6, D_V6PREF, ENTRY, ENTRY_OFF, ENTRY_PROTOCOLS, LEGACY_NAMES, REJECT,
  SERVICE_GROUPS, V4SUF, VIA, baseGroups, optionNotes,
} from "./groups.js";

export const PLATFORMS = ["mac", "windows", "android", "ios"];

export const DEFAULTS = {
  listen: "127.0.0.1",
  main_port: 10808, // mac/windows 的 mixed 代理端口（系统代理用）；手机只用 TUN
  clash_api: "127.0.0.1:9090",
  clash_api_secret: "",
  // 免流服务器（模式二）：节点 server（v4 地址）→ { v6, label, hy2_brutal?, landing? }。
  // 这些服务器的节点各派生一个 v6 入口「<label> <协议>」（同端口同凭据，服务端需监听 ::）。为空 = 模式一（v6 优先直连）
  entry_servers: {},
  // 「国外网站」的默认落地（订阅里的节点名）；不填 = 第一个落地，没有落地时为免流服务器 / 直连
  default_landing: null,
  // 自有服务器的 Hysteria2 用 Brutal（按带宽发包、丢包不降速）；服务端 ignore_client_bandwidth=false 才生效。
  // 例 { up_mbps: 30, down_mbps: 100 }；null = BBR。entry_servers 里可按服务器单独覆盖
  hy2_brutal: null,
  // 「免流服务器」默认直接选哪个入口：填协议（hysteria2 / tuic / vless / anytls）= 第一台服务器的该协议入口；
  // null = 自动选最快（在全部入口里测速，某台挂了会自动换）。也可以用 group_defaults 指定某个入口的完整名字
  entry_default: null,
  cn_dns_v6: "2400:3200::1", // 国内 CDN 只对 v6 来源的查询返回 AAAA
  cn_dns_v4: "223.5.5.5",
  direct_domains: ["neu.edu.cn"],
  // 只有 v4 的国内域名 → 同一 CDN 上有 AAAA 的「v6 孪生域名」：连接目标改成孪生域名，再 v6 直连。
  // 腾讯把 v6 放在单独的域名上（同一批节点按 Host/SNI 服务原域名），自动判断查不到 v6
  v6_aliases: { "down.qq.com": "downv6.qq.com", "dldir1.qq.com": "downv6.qq.com" },
  // 有 AAAA 但从校园网 v6 实测不通的段：直接拒绝（TCP RST），让 App 立刻回退 v4。
  // 不拒绝的话 TUN 会先替 App 完成握手，App 以为 v6 已连上，干等到超时（微信图片极慢/加载失败）
  v6_broken_cidrs: ["2402:4e00:1830:1214::/64"], // 腾讯 *.tc.qq.com / wxsnsdy.wxs.qq.com：微信图片、视频、文件下载
  exclude_nodes_regex: null, // 不作为落地的节点名（正则）
  // 订阅里 dialer-proxy 指向这些组名时，视为「先经免流服务器」
  entry_group_aliases: [],
  // 模式二：没有前置的订阅节点也先经免流服务器（「（经服务器）」，免费），另留一个「（直连 v4）」副本
  landings_via_entry: true,
  display_names: {}, // 订阅节点名 → 面板显示名（不含后缀）
  group_defaults: {}, // 分组名（总开关或例外分组）→ 默认出口，覆盖内置默认
  group_notes: {}, // 例外分组名 → 说明，覆盖内置说明
  base_notes: {}, // 总开关名 → 说明
  option_notes: {}, // 出口选项 → 说明
  // mac/windows 的固定端口：每个端口固定走一个出口，不受任何分组影响（例：给指纹浏览器）。
  // 每项 { port, outbound: <sing-box outbound 对象> 或 <已有出口名>, tag?, page? }；page 相同的端口在面板里合成一页。
  // 模式二里 outbound 对象（代理节点）和其他落地一样先经免流服务器（landings_via_entry: false 或对象里自带 detour 时不加）
  fixed_ports: [],
  panel_pages: {}, // 固定端口说明页：页名 → 说明
  rule_set_base: "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo",
  rules_dir: "/usr/local/etc/neu-v6-free/rules", // mac：本地规则集（启动不依赖网络）
  panel_dir: "/usr/local/etc/neu-v6-free/panel", // mac：面板目录
  windows_panel_dir: "C:/neu-v6-free/panel",
  windows_rules_dir: "C:/neu-v6-free/rules", // windows：「我的规则」文件所在目录
  // 本地助手端口（helper/，neu-v6-free run）：面板的「我的规则」和「📊 流量统计」从这里读写
  traffic_port: 9091,
  // 「我的规则」：在面板里随手加的规则，存在 <规则目录>/user-<目标>.json，sing-box 发现文件变了会自动重新加载，
  // 不用重新生成配置。只有 mac 后台服务和 windows 有（需要本地助手写文件）；false = 不生成
  user_rules: true,
  // 写在配置里的固定规则（所有平台都生效，优先级仅次于「我的规则」）。每项 = sing-box 路由规则的匹配条件 + outbound：
  //   { domain_suffix: ["example.com"], outbound: "直连（v6 优先）" }   outbound 可以是任意出口、总开关、分组名，或「拒绝」
  // 匹配条件常用 domain / domain_suffix / domain_keyword / ip_cidr / process_name / package_name / rule_set（如 geosite/bilibili）
  custom_rules: [],
  cache_file: "neu-v6.cache.db", // 相对 sing-box 工作目录
  // mac 用 sing-box 官方 App（而不是 mac/install.sh 装的后台服务）：在线规则集、不带网页面板（App 自带分组切换）
  mac_app: false,
  tun: true,
};

const SKIP_TYPES = new Set(["direct", "reject", "dns"]);
const DELAY_URL = "https://www.gstatic.com/generate_204";
const clone = (o) => JSON.parse(JSON.stringify(o));
const isIP = (h) => /^[\d.]+$/.test(h) || h.includes(":");

export const rsTag = (ref) => ref.replace("/", "-"); // 'geosite/category-ai-!cn' → 'geosite-category-ai-!cn'
export const CHINA_MAX_REF = "china-max-no-ip";
export const ruleSetUrl = (base, ref) => ref === CHINA_MAX_REF
  ? "https://github.com/Concrise/neu-v6-free/releases/latest/download/china-max-no-ip.srs"
  : `${base}/${ref.split("/").map(encodeURIComponent).join("/")}.srs`;

/** 本配置用到的全部规则集（kind/name）。 */
export function ruleSetRefs(platform = "mac", settings = {}) {
  const refs = [CHINA_MAX_REF, "geoip/cn", ...CN_EXTRA_SETS];
  for (const g of SERVICE_GROUPS) for (const r of g.match.rule_sets || []) if (!refs.includes(r)) refs.push(r);
  for (const c of settings.custom_rules || []) for (const r of [].concat(c.rule_set || [])) if (!refs.includes(r)) refs.push(r);
  return refs;
}

function selector(tag, members, def) {
  if (!members.includes(def)) throw new Error(`分组「${tag}」的默认出口「${def}」不在可选项里：${members.join("、")}`);
  return { type: "selector", tag, outbounds: members, default: def, interrupt_exist_connections: true };
}

const urltest = (tag, members) => ({
  type: "urltest", tag, outbounds: members, url: DELAY_URL, interval: "3m", tolerance: 50, idle_timeout: "30m",
});

/** 业务分组在该平台上的匹配规则（可能有多条：按进程、按域名、按规则集）；本平台一条都用不了时返回空数组。 */
function serviceRules(g, platform, outbound) {
  const m = g.match;
  const rules = [];
  const p = m.process?.[platform];
  if (p?.length) rules.push(platform === "android" ? { package_name: p, outbound } : { process_path_regex: p, outbound });
  if (m.domain_suffix?.length) rules.push({ domain_suffix: m.domain_suffix, outbound });
  if (m.rule_sets?.length) rules.push({ rule_set: m.rule_sets.map(rsTag), outbound });
  return rules;
}


/** 只有一个选项的选择组没有意义：删掉它，所有引用改成那个选项（可能连锁）。 */
function collapseSingles(config) {
  const map = new Map();
  for (;;) {
    const single = config.outbounds.find((o) => o.type === "selector" && o.outbounds.length === 1);
    if (!single) break;
    const to = single.outbounds[0];
    map.set(single.tag, to);
    for (const [k, v] of map) if (v === single.tag) map.set(k, to);
    config.outbounds = config.outbounds.filter((o) => o !== single);
    const sub = (t) => (t === single.tag ? to : t);
    for (const o of config.outbounds) {
      if (o.outbounds) o.outbounds = [...new Set(o.outbounds.map(sub))];
      if (o.default) o.default = sub(o.default);
      if (o.detour) o.detour = sub(o.detour);
    }
    for (const r of config.route.rules) if (r.outbound) r.outbound = sub(r.outbound);
    config.route.final = sub(config.route.final);
    for (const r of config.route.rule_set) if (r.download_detour) r.download_detour = sub(r.download_detour);
    for (const d of config.dns.servers) if (d.detour) d.detour = sub(d.detour);
  }
  return map;
}

/** 用户写的出口名里的旧版名字换成新名（fixed_ports、custom_rules、group_defaults），返回新设置和提示 */
function renameLegacy(s) {
  const seen = new Set();
  const fix = (n) => (typeof n === "string" && Object.hasOwn(LEGACY_NAMES, n) ? (seen.add(n), LEGACY_NAMES[n]) : n);
  const out = { ...s };
  if (s.fixed_ports) out.fixed_ports = s.fixed_ports.map((f) => ({ ...f, outbound: fix(f.outbound) }));
  if (s.custom_rules) out.custom_rules = s.custom_rules.map((r) => ({ ...r, outbound: fix(r.outbound) }));
  if (s.group_defaults) out.group_defaults = Object.fromEntries(Object.entries(s.group_defaults).map(([k, v]) => [fix(k), fix(v)]));
  const notes = [...seen].map((n) => `「${n}」是旧版的名字，已按「${LEGACY_NAMES[n]}」处理（可以在配置里改成新名）`);
  return { s: out, notes };
}

export function build(settings, proxies, platform = "mac", client = false) {
  if (!PLATFORMS.includes(platform)) throw new Error(`未知平台 ${platform}，可选 ${PLATFORMS.join("/")}`);
  const { s, notes: renamed } = renameLegacy({ ...DEFAULTS, ...settings });
  const servers = s.entry_servers || {};
  const serverIds = s.entry_enabled === false ? [] : Object.keys(servers);
  const tunnel = serverIds.length > 0;
  const desktop = platform === "mac" || platform === "windows";
  const aliases = new Set(s.entry_group_aliases || []);
  const exclude = s.exclude_nodes_regex ? new RegExp(s.exclude_nodes_regex) : null;
  const protoOrder = Object.keys(ENTRY_PROTOCOLS);
  const gd = { ...s.group_defaults };
  if (!tunnel) {
    for (const [key, value] of Object.entries(gd)) if (value === ENTRY) delete gd[key];
  }

  // ---- 节点 ----
  const raw = new Map(); // 订阅名 → outbound（tag 暂为订阅名）
  const entryNodes = []; // [服务器序, 协议序, outbound]
  const warnings = [...renamed];
  for (const p of proxies) {
    if (SKIP_TYPES.has(p.type)) continue;
    const o = convert(p);
    if (!o) { warnings.push(`跳过不支持的节点: ${p.name} (${p.type})`); continue; }
    const srv = servers[p.server];
    const brutal = srv ? (srv.hy2_brutal !== undefined ? srv.hy2_brutal : s.hy2_brutal) : null;
    if (p.type === "hysteria2" && brutal) Object.assign(o, brutal); // 自有服务器的 Hy2（入口与落地版本）都用 Brutal
    if (srv && !tunnel) {
      // 停用的服务器不再参与落地选择。只调整这次生成的配置，重新启用时保留默认落地。
      if (srv.landing && p.name === s.default_landing) s.default_landing = null;
      continue;
    }
    if (srv && p.type in ENTRY_PROTOCOLS && (p.type !== "vless" || "reality-opts" in p)) {
      const e = clone(o); // 派生 v6 入口：同端口同凭据，只换地址
      Object.assign(e, { server: srv.v6, tag: `${srv.label} ${ENTRY_PROTOCOLS[p.type]}` });
      entryNodes.push([serverIds.indexOf(p.server), protoOrder.indexOf(p.type), e]);
    }
    if (exclude && exclude.test(p.name)) continue;
    if (srv && !srv.landing) continue; // 自有服务器默认只当入口：作落地会经它再绕回它，流量翻倍
    if (p["dialer-proxy"]) o.detour = aliases.has(p["dialer-proxy"]) ? ENTRY : p["dialer-proxy"];
    else if (tunnel && s.landings_via_entry) o.detour = ENTRY;
    raw.set(p.name, o);
  }
  // 指向不存在的前置（订阅里的组名等）：去掉前置，按直连处理
  const missing = new Map();
  for (const o of raw.values()) {
    if (o.detour && o.detour !== ENTRY && !raw.has(o.detour)) {
      missing.set(o.detour, (missing.get(o.detour) || 0) + 1);
      delete o.detour;
    }
    if (o.detour === ENTRY && !tunnel) delete o.detour;
  }
  for (const [d, n] of missing) {
    warnings.push(`${n} 个节点的前置「${d}」不是节点，已按直连处理（若它是订阅里的免流入口组，请加到 entry_group_aliases）`);
  }
  entryNodes.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const entries = entryNodes.map((x) => x[2]);
  const entryTags = entries.map((e) => e.tag);
  if (tunnel && !entryTags.length) throw new Error("entry_servers 里的服务器在节点列表中没有找到可用入口（需要 hysteria2/tuic/reality/anytls）");
  if (client && s.default_landing && !raw.has(s.default_landing)) { warnings.push("原默认落地已失效，使用当前分组默认值"); s.default_landing = null; }
  if (s.default_landing && !raw.has(s.default_landing)) throw new Error(`默认落地「${s.default_landing}」不在节点列表里`);

  const viaEntry = (name, seen = []) => {
    const d = raw.get(name).detour;
    return d === ENTRY || (raw.has(d) && !seen.includes(d) && viaEntry(d, [...seen, name]));
  };
  const disp = (n) => s.display_names[n] ?? n;
  // 模式二：先经服务器的加「（经服务器）」，校园网 v4 直接连的加「（直连 v4）」；模式一不加
  const tag = new Map([...raw.keys()].map((n) => [n, disp(n) + (tunnel ? (viaEntry(n) ? VIA : V4SUF) : "")]));
  const nodes = [];
  for (const [n, o] of raw) {
    o.tag = tag.get(n);
    if (tag.has(o.detour)) o.detour = tag.get(o.detour);
    // 模式一：节点地址是域名时优先解析 v6，用 v6 连过去就免费
    if (!tunnel && !o.detour && !isIP(o.server)) o.domain_resolver = { server: "cn6", strategy: "prefer_ipv6" };
    nodes.push(o);
  }
  const landings = [...raw.keys()].map((n) => tag.get(n));
  // 第一跳直接是免流服务器的落地，再各生成一个校园网 v4 直连的副本
  const v4Nodes = [...raw.keys()].filter((n) => raw.get(n).detour === ENTRY).map((n) => {
    const o = { ...raw.get(n), tag: disp(n) + V4SUF };
    delete o.detour;
    return o;
  });
  const v4Landings = v4Nodes.map((o) => o.tag);
  // 客户端里加的订阅（节点带 _sub）：每个订阅一个分组「📦 订阅名」= 自动选最快 + 订阅里的全部落地
  const subOf = new Map(proxies.filter((p) => p._sub).map((p) => [p.name, p._sub]));
  const usedTags = new Set([...tag.values(), ...v4Landings, ...entryTags]);
  const uniq = (t) => { let u = t; for (let i = 2; usedTags.has(u); i++) u = `${t} ${i}`; usedTags.add(u); return u; };
  const subGroups = [...new Set([...raw.keys()].map((n) => subOf.get(n)).filter(Boolean))].map((sub) => ({
    sub, tag: uniq(`📦 ${sub}`), auto: uniq(`⚡ ${sub} 自动`),
    members: [...raw.keys()].filter((n) => subOf.get(n) === sub).map((n) => tag.get(n)),
  }));
  const subTags = subGroups.map((g) => g.tag);
  const ownServers = [...serverIds.filter(isIP).map((ip) => (ip.includes(":") ? `${ip}/128` : `${ip}/32`)),
    ...serverIds.map((k) => `${servers[k].v6}/128`)];

  // ---- 固定端口（mac/windows）----
  const fixed = desktop ? (s.fixed_ports || []).map((f) => {
    const out = typeof f.outbound === "string" ? null : clone(f.outbound);
    // 校园网 v4 常常连不上落地（实测 HK 家宽直连超时、经服务器正常），而且计费
    if (out && tunnel && s.landings_via_entry && !("detour" in out) && !SKIP_TYPES.has(out.type)) out.detour = ENTRY;
    return { port: f.port, inTag: f.tag || `port-${f.port}`, outTag: out ? out.tag : f.outbound, out, page: f.page };
  }) : [];

  // 面板里的节点可能改名、退出订阅，或随连接模式增加 / 去掉后缀。命令行配置仍严格校验。
  const choose = (group, members, fallback) => {
    const value = gd[group];
    if (!client || !value || members.includes(value)) return value ?? fallback;
    const base = [VIA, V4SUF].reduce((n, suffix) => n.endsWith(suffix) ? n.slice(0, -suffix.length) : n, String(value));
    const hit = [base + VIA, base + V4SUF, base].find((name) => members.includes(name));
    if (hit) return hit;
    warnings.push(`「${group}」原出口不可用，改用「${fallback}」`);
    return fallback;
  };

  // ---- 三个总开关 ----
  const entryDefault = gd[ENTRY] ?? entries.find((e) => e.type === s.entry_default)?.tag ?? AUTO;
  const abroadMembers = tunnel ? [...subTags, ...landings, ...v4Landings, ENTRY] : [...subTags, ...landings, D_V6PREF];
  const abroadDefault = choose(ABROAD, abroadMembers, s.default_landing ? tag.get(s.default_landing) : abroadMembers[0]);
  const switches = [
    ...(tunnel ? [selector(ENTRY, [...entryTags, AUTO, ENTRY_OFF], entryDefault), urltest(AUTO, entryTags)] : []),
    selector(CN4, tunnel ? [ENTRY, D_V4] : [D_V4], gd[CN4] ?? (tunnel ? ENTRY : D_V4)),
    selector(ABROAD, abroadMembers, abroadDefault),
  ];

  // ---- 例外分组：按类别限定可选项 ----
  const optionsFor = (g) => {
    if (g.kind === "strict") return [D_V6PREF, D_V4]; // 风控严格：只能直连
    if (g.kind === "app") return tunnel ? [D_V6PREF, D_V4, ENTRY] : [D_V6PREF, D_V4];
    return [...new Set([ABROAD, ...(tunnel ? [ENTRY] : []), ...(g.extra || []), ...subTags, ...landings, ...v4Landings])];
  };
  const services = SERVICE_GROUPS.map((g) => ({
    ...g, def: choose(g.name, optionsFor(g), tunnel ? g.def.tunnel : g.def.direct), rules: serviceRules(g, platform, g.name),
  })).filter((g) => g.rules.length); // 本平台一条规则都用不了的分组（如 iOS 上只按进程的）直接不生成

  const outbounds = [
    ...switches,
    ...services.map((g) => selector(g.name, optionsFor(g), g.def)),
    ...subGroups.flatMap((g) => [selector(g.tag, [g.auto, ...g.members], choose(g.tag, [g.auto, ...g.members], g.auto)), urltest(g.auto, g.members)]),
    ...entries,
    ...nodes,
    ...v4Nodes,
    ...fixed.filter((f) => f.out).map((f) => f.out),
    { type: "direct", tag: D_DIRECT },
    ...(tunnel ? [{ type: "direct", tag: ENTRY_OFF }] : []),
    // direct 收到的仍是域名，会用 default_domain_resolver（v4 DNS）重解析；所以按 IP 版本区分的直连都要自带 domain_resolver
    { type: "direct", tag: D_V6, domain_resolver: { server: "cn6", strategy: "ipv6_only" } },
    { type: "direct", tag: D_V4, domain_resolver: { server: "cn4", strategy: "ipv4_only" } },
    { type: "direct", tag: D_V6PREF, domain_resolver: { server: "cn6", strategy: "prefer_ipv6" } },
  ];

  // ---- 规则集 ----
  // mac 后台服务和 windows 用本地规则集（随配置一起装，启动不依赖网络：服务器不通时也能起来）；
  // 手机和 mac 的 sing-box App 在线下载、每天更新（有服务器经服务器，否则直连 v6 优先）
  const localRules = (platform === "mac" && !s.mac_app) || platform === "windows";
  const localDir = platform === "mac" ? s.rules_dir : s.windows_rules_dir;
  const ruleSets = ruleSetRefs(platform, s).map((r) => (localRules
    ? { type: "local", tag: rsTag(r), format: "binary", path: `${localDir}/${rsTag(r)}.srs` }
    : { type: "remote", tag: rsTag(r), format: "binary", url: ruleSetUrl(s.rule_set_base, r),
      download_detour: tunnel ? ENTRY : D_V6PREF, update_interval: "1d" }));
  // ---- 我的规则（面板里加，改了立即生效）----
  // 每个目标一个本地规则集文件 user-<id>.json；本地助手（helper/，neu-v6-free run）负责写，sing-box 自动重新加载
  const liveRules = s.user_rules !== false && ((platform === "mac" && !s.mac_app) || platform === "windows");
  const userDir = platform === "mac" ? s.rules_dir : s.windows_rules_dir;
  const targets = liveRules ? [
    { id: "direct", name: D_V6PREF, kind: "direct", desc: "校园网直接出去：有 IPv6 走 v6（免费），没有走 v4（计费）" },
    { id: "direct-v4", name: D_V4, kind: "direct", desc: "校园网 IPv4 直接出去（计费），网站看到校园网 IP" },
    ...(tunnel ? [
      { id: "server", name: ENTRY, kind: "server", desc: "经自己的服务器出去（免费），网站看到服务器 IP" },
      { id: "cn4", name: CN4, kind: "switch", desc: "跟随「国内仅 v4 网站」开关的选择" },
    ] : []),
    { id: "abroad", name: ABROAD, kind: "switch", desc: "跟随「国外网站」开关的选择" },
    ...services.map((g) => ({ id: g.id, name: g.name, kind: "group", desc: `跟随「${g.name}」分组的选择` })),
    { id: "reject", name: REJECT, kind: "reject", desc: "直接断开连接（屏蔽广告、跟踪等）" },
  ] : [];
  const userSets = targets.map((t) => ({ type: "local", tag: `user-${t.id}`, format: "source", path: `${userDir}/user-${t.id}.json` }));
  const toRoute = (match, target) => (target === REJECT ? { ...match, action: "reject" } : { ...match, outbound: target });
  const userRoutes = targets.map((t) => toRoute({ rule_set: [`user-${t.id}`] }, t.name));

  // ---- custom_rules（写在配置里，所有平台）----
  const known = new Set([...outbounds.map((o) => o.tag), REJECT]);
  // 本平台不支持的匹配条件去掉（iOS 不能按进程，只有安卓有包名）；去掉后什么都不剩的规则整条跳过
  const unsupported = platform === "ios" ? ["process_name", "process_path", "process_path_regex", "package_name"]
    : platform === "android" ? ["process_path", "process_path_regex"] : ["package_name"];
  const customRoutes = (s.custom_rules || []).flatMap((r, i) => {
    const { outbound, ...match } = r;
    if (!known.has(outbound)) throw new Error(`custom_rules 第 ${i + 1} 条的 outbound「${outbound}」不存在（出口、总开关、分组名或「拒绝」）`);
    for (const k of unsupported) delete match[k];
    if (match.rule_set) match.rule_set = [].concat(match.rule_set).map(rsTag);
    if (!Object.keys(match).length) return [];
    return [toRoute(match, outbound)];
  });

  const v6Any = { ip_cidr: ["::/0"] };
  const rulesOf = (pick) => services.filter(pick).flatMap((g) => g.rules);
  // ChinaMaxNoIP 两份名单转换成同一个规则集，用于识别国内，不在名单中强制指定直连出口。
  const cnSets = [CHINA_MAX_REF, ...CN_EXTRA_SETS.map(rsTag)];
  const cnV6 = [{ rule_set: cnSets }, v6Any,
    ...(s.v6_broken_cidrs?.length ? [{ ip_cidr: s.v6_broken_cidrs, invert: true }] : [])];
  const proxied = tunnel || landings.length > 0;

  // ---- 入站 ----
  const inbounds = desktop ? [
    { type: "mixed", tag: "main", listen: s.listen, listen_port: s.main_port },
    ...fixed.map((f) => ({ type: "mixed", tag: f.inTag, listen: s.listen, listen_port: f.port })),
  ] : [];
  // v4/v6 都接管：否则国外站的 v6 会绕过代理从校园网直出。
  // v6 不能用 ULA（fd00::/8）：RFC 6724 下「ULA 源 → 公网 v6」排在 IPv4 后面，系统会给 App 先返回 v4，
  // 连接进 TUN 时已是 v4 IP，「国内有 v6 就直连」就判断不到。这里用文档段（只在本机 TUN 内部，不上网）
  if (s.tun !== false) {
    inbounds.push({ type: "tun", tag: "tun", address: ["172.19.0.1/30", "2001:db8:6e75::1/126"],
      auto_route: true, strict_route: true, stack: "mixed",
      // windows：固定网卡名，本地助手的断网检查靠它区分 sing-box 的网卡和物理网卡
      ...(platform === "windows" ? { interface_name: "neu-v6" } : {}) });
  }

  const dns = proxied ? {
    servers: [
      { type: "udp", tag: "cn6", server: s.cn_dns_v6 },
      { type: "udp", tag: "cn4", server: s.cn_dns_v4 },
      { type: "https", tag: "remote", server: "1.1.1.1", detour: ABROAD },
      // 仅 v4 的国内资源从实际出口查地址，避免校园网 CDN 地址被带到海外服务器。
      ...(tunnel ? [{ type: "https", tag: "cn-fallback", server: "1.1.1.1", detour: CN4 }] : []),
      { type: "fakeip", tag: "fakeip", inet4_range: "198.18.0.0/15", inet6_range: "fc00::/18" },
    ],
    rules: [
      { domain_suffix: s.direct_domains, server: "cn4" },
      // 模式二保留 A 的 fakeip，让连接进来时仍有域名；路由阶段主动查 v6，不能依赖应用自己选择 AAAA。
      tunnel ? { rule_set: cnSets, query_type: ["AAAA"], server: "cn6" } : { rule_set: cnSets, server: "cn6" },
      // 其余（国外域名、模式二的国内 A 记录）给 fakeip，连接时由代理端解析
      { query_type: ["A", "AAAA"], server: "fakeip" },
    ],
    final: "remote",
    independent_cache: true,
  } : {
    // 没有任何代理：全部本机解析。v6 DNS 才会给国内 CDN 返回 AAAA
    servers: [
      { type: "udp", tag: "cn6", server: s.cn_dns_v6 },
      { type: "udp", tag: "cn4", server: s.cn_dns_v4 },
    ],
    rules: [{ domain_suffix: s.direct_domains, server: "cn4" }],
    final: "cn6",
    independent_cache: true,
  };

  const route = {
    rule_set: [...ruleSets, ...userSets],
    rules: [
      ...fixed.map((f) => ({ inbound: [f.inTag], outbound: f.outTag })),
      // 放在 sniff 前：TUN 能在握手前就拒绝，App 马上收到 RST 改用 v4
      ...(s.v6_broken_cidrs?.length ? [{ ip_cidr: s.v6_broken_cidrs, action: "reject" }] : []),
      { action: "sniff" },
      { protocol: "dns", action: "hijack-dns" },
      { ip_is_private: true, outbound: D_DIRECT },
      // ping（ICMP）没有端口，查不出是哪个进程，按 App 分的规则（如英雄联盟）接不住；往下会落进「国内仅 v4 网站」或「国外网站」，
      // 而代理出口都不支持 ICMP，TUN 会自己回一个 <1ms 的假应答（连不存在的 IP 也「通」），WeGame 测大区延迟、ping 排查都不准。一律直连
      { network: ["icmp"], outbound: D_DIRECT },
      // 自己的服务器（SSH、面板等）直连，不绕去落地
      ...(ownServers.length ? [{ ip_cidr: ownServers, outbound: D_DIRECT }] : []),
      { domain_suffix: s.direct_domains, outbound: D_DIRECT },
      // 面板顶部的「规则 / 全局 / 直连」（Clash API 的 mode）：全局 = 全部走「国外网站」的选择；直连 = 全部校园网直连（v6 优先）
      ...(proxied ? [{ clash_mode: "Global", outbound: ABROAD }, { clash_mode: "Direct", outbound: D_V6PREF }] : []),
      // v6 孪生域名：只改拨号目标，TLS 的 SNI/证书仍是原域名
      ...Object.entries(s.v6_aliases || {}).map(([src, dst]) => (
        { domain: [src], action: "route", outbound: D_V6, override_address: dst })),
      // 「我的规则」与 custom_rules：用户明确指定的，优先于所有内置分组
      ...userRoutes,
      ...customRoutes,
      // 风控类与 App 类例外最先匹配：整个 App / 整个登录支付入口一起决定，不拆
      ...rulesOf((g) => g.kind === "strict" || g.kind === "app"),
      // 海外 QUIC（UDP 443）直接拒绝：浏览器会先试 QUIC，套在多层代理里常卡好几秒才回退 TCP；
      // 拒绝后立刻走 TCP。国内（含直连的微信等）不受影响。没有代理时不需要
      ...(proxied ? [{ type: "logical", mode: "and", action: "reject",
        rules: [{ network: ["udp"], port: [443] }, { rule_set: [...cnSets, "geoip-cn"], invert: true }] }] : []),
      // 系统代理传来的是域名，不带应用选中的 IP，两个模式都必须主动判断。
      { rule_set: cnSets, action: "resolve", server: "cn6", strategy: "prefer_ipv6" },
      // resolve 的地址列表会直接用于拨号；再筛成纯 v6，避免「直连 v6」偷偷回退到计费 v4。
      { type: "logical", mode: "and", rules: cnV6, action: "resolve", server: "cn6", strategy: "ipv6_only" },
      { type: "logical", mode: "and", rules: cnV6, outbound: D_V6 },
      // 这里仅接住原始目标就是国内 v6 IP 的连接，不能让探测得到的坏 v6 再绕回直连。
      { ip_version: 6, rule_set: ["geoip-cn"], outbound: D_V6 },
      ...rulesOf((g) => g.kind === "foreign" && g.where === "before_cn"),
      // 下面都是只有 v4 的连接
      // 本次出口选服务器，就在服务器出口查 A；选直连 v4，就从本机查。覆盖前面探测留下的本地 A。
      { rule_set: cnSets, action: "resolve", server: tunnel ? "cn-fallback" : "cn6", strategy: "ipv4_only" },
      { rule_set: cnSets, outbound: CN4 },
      ...rulesOf((g) => g.kind === "foreign" && g.where === "after_cn"),
      // 直接访问国内 v4 IP 的连接（v6 的已在前面直连）
      { rule_set: ["geoip-cn"], outbound: CN4 },
    ],
    final: ABROAD,
    default_domain_resolver: "cn4",
    // 出站绑定物理网卡，避免自身连接被 TUN 抓回形成环路
    auto_detect_interface: true,
  };
  // 识别发起连接的进程：按 App 分流 + 面板里能看到是哪个 App（iOS 不支持）
  if (platform !== "ios") route.find_process = true;

  const experimental = { cache_file: { enabled: true, path: s.cache_file, store_fakeip: true } };
  if (platform === "windows" || localRules) {
    experimental.clash_api = {
      external_controller: s.clash_api,
      secret: s.clash_api_secret,
      external_ui: platform === "mac" ? s.panel_dir : s.windows_panel_dir,
      default_mode: "Rule", // 与 clash_mode 规则里的 Global / Direct 同样大写，面板的模式列表才整齐
    };
  }

  // 固定端口写的出口名必须存在：sing-box check 发现不了，运行时这个端口的每个连接都会被直接断开
  for (const f of fixed) {
    if (!f.out && !known.has(f.outTag)) {
      throw new Error(`fixed_ports 端口 ${f.port} 的 outbound「${f.outTag}」不存在（写出口名、总开关、分组名，或直接写一个 outbound 对象；直连 v4 是「${D_V4}」）`);
    }
  }
  const config = { log: { level: "warn", timestamp: true }, dns, inbounds, outbounds, route, experimental };
  collapseSingles(config);
  const finalTags = new Set(config.outbounds.map((o) => o.tag));

  const selectors = new Map(config.outbounds.filter((o) => o.type === "selector").map((o) => [o.tag, o]));
  const notes = { ...optionNotes(), ...s.option_notes };
  const panel = {
    node_notes: nodeNotes(config, tunnel ? entryTags : [], notes, tunnel, new Set(fixed.filter((f) => f.out).map((f) => f.outTag))),
    groups: [
      ...baseGroups(tunnel).filter(([n]) => selectors.has(n))
        .map(([n, d]) => ({ name: n, desc: s.base_notes[n] ?? d, kind: "base", default: selectors.get(n).default })),
      ...services.filter((g) => selectors.has(g.name))
        .map((g) => ({ name: g.name, desc: s.group_notes[g.name] ?? g.desc, kind: "service", default: selectors.get(g.name).default })),
    ],
    info: fixedPages(fixed, s.panel_pages),
    notes,
    entry: tunnel ? ENTRY : null,
    via_suffix: VIA,
    v4_suffix: V4SUF,
    traffic_port: s.traffic_port,
    mode: tunnel ? "tunnel" : "direct",
    platform,
    clash_modes: proxied,
    subscriptions: subGroups.filter((g) => finalTags.has(g.tag)).map((g) => ({ name: g.sub, group: g.tag, auto: g.auto, nodes: g.members })),
    custom_rules: (s.custom_rules || []).map(({ outbound, ...match }) => ({
      match: Object.entries(match).map(([k, v]) => `${k}: ${[].concat(v).join(", ")}`).join("；"), outbound,
    })),
    // 只有一个选项被合并掉的目标（如模式一没有落地时的「国外网站」）不在面板里出现，它的规则文件仍然有效
    user_targets: targets.filter((t) => t.name === REJECT || finalTags.has(t.name))
      .map((t) => ({ id: t.id, name: t.name, kind: t.kind, desc: t.desc })),
  };
  return { config, panel, warnings, mode: tunnel ? "tunnel" : "direct" };
}

/** 按节点的实际前置链给出说明：是否经免流服务器、是否计费。 */
function nodeNotes(cfg, entries, optNotes, tunnel, skip) {
  const byTag = Object.fromEntries(cfg.outbounds.map((o) => [o.tag, o]));
  const viaEntry = (t, seen = []) => {
    const d = byTag[t]?.detour;
    return d === ENTRY || (d != null && !seen.includes(d) && viaEntry(d, [...seen, t]));
  };
  const notes = {};
  for (const o of cfg.outbounds) {
    const t = o.tag;
    if (["selector", "direct", "urltest"].includes(o.type) || t in optNotes || skip.has(t)) continue; // 固定端口的出口在说明页里讲
    if (entries.includes(t)) notes[t] = "校园网 IPv6 连到这台服务器（免费）";
    else if (viaEntry(t)) {
      notes[t] = o.detour === ENTRY ? "先经免流服务器，再到此落地（免费）" : `先经免流服务器，再经「${o.detour}」到此落地（免费）`;
    } else if (tunnel) notes[t] = "校园网 IPv4 直接连此落地（计费，延迟低）";
    else notes[t] = o.detour ? `经「${o.detour}」再到此落地` : "节点地址有 IPv6 时用 v6 连接（免费），否则 v4（计费）";
  }
  return notes;
}

/** 固定端口说明页：同一 page 的端口合成一页，页名后附端口范围。 */
function fixedPages(fixed, pages) {
  const byPage = new Map();
  for (const f of fixed) {
    const key = f.page || `🔌 固定端口 ${f.port}`;
    if (!byPage.has(key)) byPage.set(key, []);
    byPage.get(key).push(f);
  }
  return [...byPage].map(([page, fs]) => {
    const span = fs.length === 1 ? `${fs[0].port}` : `${fs[0].port}-${fs[fs.length - 1].port}`;
    const lines = fs.map((f) => `127.0.0.1:${f.port} → ${f.outTag}`).join("；");
    const desc = pages[page] ?? "每个端口固定走一个出口，与其他分组完全隔离，切换任何分组都不影响它们";
    return { name: `${page}(${span})`, desc: `${desc}：${lines}。` };
  });
}
