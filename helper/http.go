package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"
)

// 只监听 127.0.0.1。/rules、/profile、/fetch、/apply、/update 都要带和 Clash API 相同的密钥；
// 浏览器里别的网站也能向 127.0.0.1 发请求，所以网页发来的请求只认面板页面：助手自己提供的 /ui/，
// 以及 sing-box 提供的旧地址（9090/ui）。面板由助手提供，内核停着（暂停、冲突、等 App）也能打开。

func (h *Helper) serve(ln net.Listener) {
	srv := &http.Server{Handler: http.HandlerFunc(h.handle), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		logf("本地助手的 HTTP 服务停了：%v", err)
	}
}

func (h *Helper) reply(w http.ResponseWriter, r *http.Request, code int, v any) {
	var body []byte
	if b, ok := v.([]byte); ok {
		body = b
	} else {
		body = marshal(v)
	}
	h.cors(w, r)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	w.Write(body)
}

func (h *Helper) cors(w http.ResponseWriter, r *http.Request) {
	if o := r.Header.Get("Origin"); h.conf().Origins[o] { // 状态页和助手同源，不需要跨域头
		w.Header().Set("Access-Control-Allow-Origin", o)
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT")
	}
}

func (h *Helper) ownOrigin(o string) bool {
	return o == fmt.Sprintf("http://127.0.0.1:%d", h.port) || o == fmt.Sprintf("http://localhost:%d", h.port)
}

// 网页发来的请求只认面板页面（助手自己的页面，或 sing-box 提供的面板），并且要带密钥
func (h *Helper) authorized(r *http.Request) bool {
	c := h.conf()
	if o := r.Header.Get("Origin"); o != "" && !c.Origins[o] && !h.ownOrigin(o) {
		return false
	}
	return c.Secret == "" || r.Header.Get("Authorization") == "Bearer "+c.Secret
}

// 面板目录里的静态文件。不列目录；不缓存，一键更新换了面板后立刻用上
func (h *Helper) servePanel(w http.ResponseWriter, r *http.Request) {
	dir := h.conf().UI
	if dir == "" {
		dir = h.p.Panel()
	}
	rel := strings.TrimPrefix(r.URL.Path, "/ui")
	if rel != "/" && strings.HasSuffix(rel, "/") {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	r2 := r.Clone(r.Context())
	r2.URL.Path = rel
	http.FileServer(http.Dir(dir)).ServeHTTP(w, r2)
}

func readBody(r *http.Request, limit int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, bad("内容太大")
	}
	return b, nil
}

func readObj(r *http.Request, limit int64) (obj, error) {
	b, err := readBody(r, limit)
	if err != nil {
		return nil, err
	}
	var o obj
	if len(strings.TrimSpace(string(b))) == 0 {
		return obj{}, nil
	}
	if json.Unmarshal(b, &o) != nil || o == nil {
		return nil, bad("请求格式不对")
	}
	return o, nil
}

// 出错时：说给用户听的错误回 400，其他回 500
func (h *Helper) fail(w http.ResponseWriter, r *http.Request, err error, prefix string) {
	if errors.Is(err, errProfileConflict) {
		h.reply(w, r, 409, obj{"error": err.Error()})
		return
	}
	if isUserError(err) {
		h.reply(w, r, 400, obj{"error": err.Error()})
	} else {
		h.reply(w, r, 500, obj{"error": prefix + err.Error()})
	}
}

func (h *Helper) handle(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if e := recover(); e != nil {
			logf("处理 %s %s 出错：%v", r.Method, r.URL.Path, e)
			h.reply(w, r, 500, obj{"error": fmt.Sprintf("出错了：%v", e)})
		}
	}()
	path, m := r.URL.Path, r.Method
	if m == "OPTIONS" {
		h.cors(w, r)
		w.WriteHeader(204)
		return
	}
	c := h.conf()
	switch {
	case path == "/health" && m == "GET":
		running := h.sb.running() || h.noSB // 开发调试：用的是外面已经在运行的 sing-box
		var safe, fb any
		if s := h.safeMode(); s != nil {
			safe = s
		}
		if f := h.fallback(); f != nil {
			fb = f
		}
		var conflict, env any
		if x := h.conflict.Load(); x != nil {
			conflict = x
		}
		if s := h.app.Load(); s != nil {
			if e := s.env.Load(); e != nil {
				env = e
			}
		}
		uv := h.updateView()
		h.reply(w, r, 200, obj{"ok": true, "rules": len(c.Targets) > 0, "traffic": true, "apply": true, "client": true, "panel": true,
			"profile_rev": h.profileRev.Load(), "desktop": h.desktop, "waiting_for_app": h.waitingForApp(), "singbox": running, "tun": running && tunUp(c.TunName),
			"safe_mode": safe, "conflict": conflict, "env": env, "server_fallback": fb, "clash_api": c.API, "main_port": mainPort(c.Raw),
			"server_checked": h.serverChecked.Load(), "version": h.currentVersion(), "helper": version,
			"update": obj{"latest": uv["latest"], "available": uv["available"]}})

	case path == "/" && m == "GET":
		// 有面板就去面板；面板文件缺了（旧安装、更新到一半）才用这个最简单的状态页
		dir := c.UI
		if dir == "" {
			dir = h.p.Panel()
		}
		if exists(dir + "/index.html") {
			http.Redirect(w, r, "/ui/", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		io.WriteString(w, statusPage)

	case path == "/ui" && m == "GET":
		http.Redirect(w, r, "/ui/", http.StatusMovedPermanently)

	case strings.HasPrefix(path, "/ui/") && (m == "GET" || m == "HEAD"):
		h.servePanel(w, r)

	case path == "/traffic" && m == "GET":
		h.reply(w, r, 200, h.traffic.view())

	case path == "/traffic/sites" && m == "GET":
		w.Header().Set("Cache-Control", "no-store")
		if c.Secret == "" || !h.authorized(r) {
			h.reply(w, r, 401, obj{"error": "密钥不对"})
			return
		}
		data, err := h.traffic.sitesView(r.URL.Query().Get("kind"), r.URL.Query().Get("month"))
		if err != nil {
			h.fail(w, r, err, "")
			return
		}
		h.reply(w, r, 200, data)

	case path == "/ip/owner" && m == "GET":
		w.Header().Set("Cache-Control", "no-store")
		if c.Secret == "" || !h.authorized(r) {
			h.reply(w, r, 401, obj{"error": "密钥不对"})
			return
		}
		ip, err := netip.ParseAddr(r.URL.Query().Get("ip"))
		if err == nil {
			_, err = ownerQuery(ip)
		}
		if err != nil {
			h.reply(w, r, 400, obj{"error": "只能识别公网 IPv6 地址"})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		h.reply(w, r, 200, cachedOwner(ctx, ip))

	case (path == "/app/open" || path == "/app/close") && m == "POST":
		if !h.desktop || h.noSB || r.Header.Get("Origin") != "" || c.Secret == "" || !h.authorized(r) {
			h.reply(w, r, 403, obj{"error": "需要桌面客户端和面板密钥"})
			return
		}
		body, err := readObj(r, 4096)
		pid := int(getNum(body, "pid"))
		if err != nil || pid <= 1 || pid > 1<<31-1 {
			h.reply(w, r, 400, obj{"error": "无效的桌面进程"})
			return
		}
		if path == "/app/open" {
			var env *appEnv
			if _, ok := body["env"]; ok {
				env = parseEnv(getObj(body, "env"))
			}
			if err := h.openAppSession(pid, env); err != nil {
				h.fail(w, r, err, "")
				return
			}
		} else if s := h.app.Load(); s != nil && s.pid == pid {
			h.closeAppSession(s)
		}
		h.reply(w, r, 200, obj{"ok": true})

	case path == "/recheck" && m == "POST":
		if !h.authorized(r) {
			h.reply(w, r, 401, obj{"error": "密钥不对"})
			return
		}
		res, err := h.recheck()
		if err != nil {
			h.fail(w, r, err, "")
			return
		}
		h.reply(w, r, 200, res)

	case (path == "/pause" || path == "/resume") && m == "POST":
		if !h.authorized(r) {
			h.reply(w, r, 401, obj{"error": "密钥不对"})
			return
		}
		if path == "/pause" {
			body, _ := readObj(r, 1<<16)
			reason := getStr(body, "reason")
			if reason == "" {
				reason = "手动暂停"
			}
			h.pause(reason)
			h.reply(w, r, 200, obj{"ok": true})
			return
		}
		res, err := h.resume()
		if err != nil {
			h.fail(w, r, err, "")
			return
		}
		h.reply(w, r, 200, res)

	case strings.HasPrefix(path, "/rules"):
		if !h.authorized(r) {
			h.reply(w, r, 401, obj{"error": "密钥不对"})
			return
		}
		if len(c.Targets) == 0 {
			h.reply(w, r, 404, obj{"error": "这份配置没有开「我的规则」（user_rules: false）"})
			return
		}
		if path == "/rules" && m == "GET" {
			h.rulesMu.Lock()
			v := rulesView(c, h.loadRules(c))
			h.rulesMu.Unlock()
			h.reply(w, r, 200, v)
			return
		}
		op := map[string]string{"POST /rules": "add", "POST /rules/delete": "delete", "PUT /rules": "replace"}[m+" "+path]
		if op == "" {
			h.reply(w, r, 404, obj{"error": "not found"})
			return
		}
		body, err := readObj(r, 1<<20)
		if err != nil {
			h.fail(w, r, err, "")
			return
		}
		v, err := h.rulesChange(op, body)
		if err != nil {
			h.fail(w, r, err, "保存失败：")
			return
		}
		h.reply(w, r, 200, v)

	case path == "/apply" && m == "POST" && r.Header.Get("Origin") == "":
		// 本机命令（neu-v6-free apply）：交来生成目录的路径；必须有密钥
		if c.Secret == "" || r.Header.Get("Authorization") != "Bearer "+c.Secret {
			h.reply(w, r, 401, obj{"error": "密钥不对"})
			return
		}
		body, err := readObj(r, 1<<16)
		if err == nil {
			var res obj
			if res, err = h.applyDir(getStr(body, "src")); err == nil {
				h.reply(w, r, 200, res)
				return
			}
		}
		h.fail(w, r, err, "更新失败：")

	case path == "/profile" || path == "/fetch" || path == "/apply" || strings.HasPrefix(path, "/update"):
		// 面板的客户端功能（设置、订阅、安装面板生成的配置、更新）：只认面板页面 + 密钥
		if c.Secret == "" || !h.authorized(r) {
			h.reply(w, r, 401, obj{"error": "密钥不对"})
			return
		}
		h.client(w, r)

	default:
		h.reply(w, r, 404, obj{"error": "not found"})
	}
}

func (h *Helper) client(w http.ResponseWriter, r *http.Request) {
	path, m := r.URL.Path, r.Method
	var res any
	var err error
	switch m + " " + path {
	case "GET /profile":
		res = h.profileView()
	case "PUT /profile":
		var b []byte
		if b, err = readBody(r, maxBody); err == nil {
			var rev int
			if rev, err = h.saveProfile(b); err == nil {
				res = obj{"ok": true, "rev": rev}
			} else if errors.Is(err, errProfileConflict) {
				h.reply(w, r, 409, obj{"error": err.Error()})
				return
			}
		}
	case "GET /update":
		h.upd.mu.Lock()
		checked := h.upd.checked != ""
		h.upd.mu.Unlock()
		if checked {
			res = h.updateView()
		} else {
			res = h.checkUpdate()
		}
	case "POST /update/check":
		res = h.checkUpdate()
	case "POST /update/install":
		res, err = h.installUpdate()
	case "POST /fetch":
		var body obj
		if body, err = readObj(r, maxBody); err == nil {
			res, err = fetchSubscription(getStr(body, "url"))
		}
	case "POST /apply":
		var body obj
		if body, err = readObj(r, maxBody); err == nil {
			res, err = h.applyInline(body)
		}
	default:
		h.reply(w, r, 404, obj{"error": "not found"})
		return
	}
	if err != nil {
		h.fail(w, r, err, "出错了：")
		return
	}
	h.reply(w, r, 200, res)
}

// sing-box 停掉时面板（由 sing-box 提供）打不开，助手自己给一个最简单的状态页
const statusPage = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>校园网 v6 免流 · 状态</title><style>:root{color-scheme:light dark;--bg:#f5f6f8;--text:#1c2027;--line:#e1e4ea;--ok:#157f3b;--warn:#b45309;--accent:#2457d6;--muted:#646b78}
@media (prefers-color-scheme:dark){:root{--bg:#14161b;--text:#e7e9ee;--line:#2c303a;--ok:#5fd38a;--warn:#f2b35c;--accent:#7aa2ff;--muted:#a0a6b2}}
body{font:15px/1.6 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;max-width:620px;margin:40px auto;padding:0 16px;color:var(--text);background:var(--bg)}a{color:var(--accent)}
.card{border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:12px 0}.ok{color:var(--ok)}.warn{color:var(--warn)}button{padding:6px 14px;border-radius:8px;border:1px solid #2457d6;background:#2457d6;color:#fff;cursor:pointer}
input{padding:6px 10px;border:1px solid var(--line);border-radius:8px}.muted{color:var(--muted);font-size:13px}</style></head><body>
<h2>校园网 v6 免流 · 状态</h2><div class="card" id="st">读取中……</div>
<div class="card"><input type="password" id="sec" placeholder="面板密钥"> <button id="go"></button><p class="muted" id="msg"></p></div>
<p class="muted">面板文件缺失，重新运行安装程序可以恢复。</p>
<script>
const $=(i)=>document.getElementById(i);let h=null;try{$("sec").value=localStorage.getItem("neu-secret")||""}catch{}
async function load(){h=await (await fetch("/health",{cache:"no-store"})).json();
$("go").disabled=!!h.waiting_for_app;
if(h.waiting_for_app){$("st").textContent="正在使用普通网络。请打开「校园网 v6 免流」App。";$("go").textContent="等待 App 启动";return;}
$("st").className="card "+(h.safe_mode||!h.singbox||h.server_fallback?"warn":"ok");
$("st").textContent=h.safe_mode?"已暂停 · "+h.safe_mode.reason:!h.singbox?"内核未启动":h.server_fallback?"临时直连 · IPv4 计费":"运行中";
$("go").textContent=h.safe_mode||!h.singbox?"重新启用":"暂停";}
$("go").onclick=async()=>{const s=$("sec").value.trim();try{localStorage.setItem("neu-secret",s)}catch{}
$("msg").textContent="处理中……（重新启用要等十几秒确认能上网）";
const r=await fetch(h.safe_mode||!h.singbox?"/resume":"/pause",{method:"POST",headers:{Authorization:"Bearer "+s}});
const d=await r.json().catch(()=>({}));$("msg").textContent=r.ok?"完成":(d.error||("失败 "+r.status));load();};
load();</script></body></html>`
