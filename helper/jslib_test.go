package main

import (
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 临时安装目录，面板目录的 lib 指向仓库里的 lib（和发布包里装的是同一份）
func jsHelper(t *testing.T) *Helper {
	t.Helper()
	dir := t.TempDir()
	p := Paths{Var: dir, Etc: dir, Bin: dir, Data: dir}
	ui := filepath.Join(dir, "panel")
	os.MkdirAll(ui, 0o755)
	lib, _ := filepath.Abs("../lib")
	if err := os.Symlink(lib, filepath.Join(ui, "lib")); err != nil {
		t.Fatal(err)
	}
	h := &Helper{p: p, sb: &SingBox{p: p}}
	h.cur.Store(&Conf{Secret: "demo", UI: ui})
	return h
}

func TestJSGenerate(t *testing.T) {
	h := jsHelper(t)
	js, err := loadJS(h.panelLib())
	if err != nil {
		t.Fatal(err)
	}
	profile := obj{"settings": obj{"main_port": 17890}, "subscriptions": []any{}, "nodes": []any{
		obj{"name": "演示", "type": "trojan", "server": "192.0.2.1", "port": 443, "password": "demo", "sni": "example.com"}}}
	defaults := obj{"platform": "mac", "clash_api": "127.0.0.1:9090", "clash_api_secret": "demo", "listen": "127.0.0.1", "main_port": 10808, "traffic_port": 9091}
	var g struct {
		Config   obj `json:"config"`
		RuleSets obj `json:"rule_sets"`
	}
	if err := js.call(`return P.generate(a[0], a[1]);`, &g, profile, defaults); err != nil {
		t.Fatal(err)
	}
	if getStr(getObj(getObj(g.Config, "experimental"), "clash_api"), "secret") != "demo" || int(getNum(mainInbound(g.Config), "listen_port")) != 17890 {
		t.Fatalf("生成的配置不对：%v", g.Config["inbounds"])
	}
	if _, ok := g.Config["outbounds"]; !ok || len(g.RuleSets) == 0 {
		t.Fatal("缺少出站或规则集")
	}
	// base64 订阅、节点链接：靠 atob、TextDecoder、URL 补丁
	var r struct {
		Proxies []obj `json:"proxies"`
	}
	sub := base64.StdEncoding.EncodeToString([]byte("trojan://demo@192.0.2.1:80?sni=example.com#%E9%A6%99%E6%B8%AF"))
	if err := js.call(`return __m["subscription.js"].parseSubscription(a[0]);`, &r, sub); err != nil || len(r.Proxies) != 1 {
		t.Fatalf("解析 base64 订阅失败：%v %v", err, r)
	}
	if p := r.Proxies[0]; p["name"] != "香港" || int(getNum(p, "port")) != 80 || p["sni"] != "example.com" {
		t.Fatalf("节点解析不对：%v", p)
	}
}

func TestModuleScriptRejectsUnknownExport(t *testing.T) {
	if _, err := moduleScript("x.js", "export * from \"./y.js\";\n"); err == nil {
		t.Fatal("认不出的 export 应该报错")
	}
}

func TestSubscriptionUpdater(t *testing.T) {
	h := jsHelper(t)
	fail := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail {
			w.WriteHeader(503)
			return
		}
		w.Header().Set("subscription-userinfo", "upload=1; download=2; total=100")
		w.Write([]byte("proxies:\n  - {name: 新节点, type: trojan, server: 192.0.2.5, port: 443, password: demo}\n"))
	}))
	defer srv.Close()
	url := srv.URL + "/sub?token=secret-token"
	old := []any{obj{"name": "旧节点", "type": "trojan", "server": "192.0.2.6", "port": 443, "password": "demo"}}
	write := func(updated string) {
		h.profMu.Lock()
		defer h.profMu.Unlock()
		h.writeProfileLocked(obj{"subscriptions": []any{obj{"id": "a", "name": "A", "url": url, "proxies": old, "updated": updated}}, "nodes": []any{}})
	}
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	write("2026-12-15T06:00:00Z") // 6 小时前，默认 12 小时：不该更新
	if names, err := h.updateSubs(now); err != nil || len(names) != 0 {
		t.Fatalf("没到时间也更新了：%v %v", names, err)
	}

	fail = true
	write("2026-12-14T00:00:00Z")
	if _, err := h.updateSubs(now); err != nil {
		t.Fatal(err)
	}
	p, _ := h.readProfile()
	s := getList(p, "subscriptions")[0].(map[string]any)
	if getStr(s, "error") == "" || strings.Contains(getStr(s, "error"), "secret-token") || getList(s, "proxies")[0].(map[string]any)["name"] != "旧节点" || p["pending"] == true {
		t.Fatalf("失败时应保留旧节点、记录不含链接的原因：%v", s)
	}
	if names, _ := h.updateSubs(now.Add(30 * time.Minute)); len(names) != 0 {
		t.Fatal("失败后 1 小时内不该重试")
	}

	fail = false
	names, err := h.updateSubs(now.Add(2 * time.Hour))
	p, _ = h.readProfile()
	s = getList(p, "subscriptions")[0].(map[string]any)
	if err != nil || len(names) != 1 || p["pending"] != true || getList(s, "proxies")[0].(map[string]any)["name"] != "新节点" || s["error"] != nil {
		t.Fatalf("更新后应换上新节点并标记待应用：%v %v %v", names, err, s)
	}
}

func TestProfileRevision(t *testing.T) {
	h := jsHelper(t)
	rev, err := h.saveProfile([]byte(`{"subscriptions":[]}`)) // 旧面板不带 rev
	if err != nil || rev != 1 {
		t.Fatal(rev, err)
	}
	if rev, err = h.saveProfile([]byte(`{"rev":1,"nodes":[]}`)); err != nil || rev != 2 {
		t.Fatal(rev, err)
	}
	if _, err = h.saveProfile([]byte(`{"rev":1,"nodes":[]}`)); !errors.Is(err, errProfileConflict) {
		t.Fatal("过期的保存应被拒")
	}
	code, o := call(h, "PUT", "/profile", "", `{"rev":1}`)
	if code != 409 || getStr(o, "error") == "" {
		t.Fatal("接口应回 409", code)
	}
}
