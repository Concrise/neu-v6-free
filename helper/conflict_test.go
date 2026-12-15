package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func stubConflict(t *testing.T, c **Conflict) {
	t.Helper()
	old := detectConflict
	detectConflict = func(*Conf) *Conflict { return *c }
	t.Cleanup(func() { detectConflict = old })
}

func call(h *Helper, method, path, origin, body string) (int, obj) {
	req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer demo")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	w := httptest.NewRecorder()
	h.handle(w, req)
	var o obj
	json.Unmarshal(w.Body.Bytes(), &o)
	return w.Code, o
}

// 冲突只挡住内核，不写安全模式；关掉冲突软件后重新检测，或退出 App，都不留痕迹
func TestConflictBlocksStart(t *testing.T) {
	h := pausedDesktop(t)
	h.port = 9091
	os.Remove(h.p.SafeFile())
	busy := &Conflict{Ports: "9090", Tun: "utun9"}
	stubConflict(t, &busy)
	pid := os.Getpid()
	env := `{"pid":%d,"env":{"system_proxy":"127.0.0.1:7897","clients":["Clash Verge"]}}`
	if code, _ := call(h, "POST", "/app/open", "", fmt.Sprintf(env, pid)); code != 200 {
		t.Fatal("打开会话失败")
	}
	if h.conflict.Load() == nil || h.sb.running() || h.safeMode() != nil {
		t.Fatal("冲突时应不启动内核，也不进安全模式")
	}
	h.superviseTick()
	if h.sb.running() || h.safeMode() != nil {
		t.Fatal("看护不应绕过冲突启动内核")
	}
	_, health := call(h, "GET", "/health", "", "")
	if getObj(health, "conflict")["tun"] != "utun9" || getStr(getObj(health, "env"), "system_proxy") != "127.0.0.1:7897" {
		t.Fatalf("/health 缺少冲突或环境：%v", health)
	}
	if code, o := call(h, "POST", "/recheck", "http://127.0.0.1:9091", ""); code != 400 || getStr(o, "error") == "" {
		t.Fatal("冲突仍在时重新检测应失败")
	}
	if code, _ := call(h, "POST", "/recheck", "https://evil.example", ""); code != 401 {
		t.Fatal("别的网站不能触发重新检测")
	}
	if _, err := h.resume(); err == nil {
		t.Fatal("冲突仍在时不应重新启用")
	}
	call(h, "POST", "/app/close", "", fmt.Sprintf(`{"pid":%d}`, pid))
	if h.conflict.Load() != nil || h.safeMode() != nil {
		t.Fatal("退出 App 应清掉冲突，且不留安全模式")
	}
}

func TestPanelServedByHelper(t *testing.T) {
	h := pausedDesktop(t)
	h.port = 9091
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "lib"), 0o755)
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("<p>panel</p>"), 0o644)
	os.WriteFile(filepath.Join(dir, "lib", "build.js"), []byte("export {}"), 0o644)
	os.WriteFile(filepath.Join(filepath.Dir(dir), "secret.txt"), []byte("x"), 0o644)
	h.cur.Store(&Conf{Secret: "demo", UI: dir})
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.handle(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	if w := get("/ui/"); w.Code != 200 || !bytes.Contains(w.Body.Bytes(), []byte("panel")) || w.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("/ui/ 应提供面板：%d", w.Code)
	}
	if w := get("/ui/lib/build.js"); w.Code != 200 {
		t.Fatal("面板模块应可读取")
	}
	if w := get("/ui/lib/"); w.Code != 404 {
		t.Fatal("不应列目录")
	}
	if w := get("/ui/../secret.txt"); w.Code == 200 {
		t.Fatal("不应读到面板目录以外的文件")
	}
	if w := get("/"); w.Code != 302 || w.Header().Get("Location") != "/ui/" {
		t.Fatal("首页应转到面板")
	}
	if code, _ := call(h, "GET", "/profile", "http://127.0.0.1:9091", ""); code != 200 {
		t.Fatal("助手自己提供的面板应能读设置")
	}
}
