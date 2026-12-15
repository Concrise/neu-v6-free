package main

import (
	"bytes"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"
)

// 临时安装目录没有内核。预先暂停，避免触碰当前电脑的网络。
func pausedDesktop(t *testing.T) *Helper {
	t.Helper()
	dir := t.TempDir()
	p := Paths{Var: dir, Etc: dir, Bin: dir, Data: dir}
	h := &Helper{desktop: true, p: p, sb: &SingBox{p: p}}
	h.cur.Store(&Conf{Secret: "demo"})
	if err := os.WriteFile(p.SafeFile(), marshal(SafeMode{Reason: "手动暂停"}), 0600); err != nil {
		t.Fatal(err)
	}
	return h
}

func TestDesktopSession(t *testing.T) {
	h := pausedDesktop(t)
	post := func(action, secret, origin string, pid int) int {
		req := httptest.NewRequest("POST", "/app/"+action, bytes.NewBufferString(fmt.Sprintf(`{"pid":%d}`, pid)))
		req.Header.Set("Authorization", "Bearer "+secret)
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		h.handle(w, req)
		return w.Code
	}
	pid := os.Getpid()
	if !h.waitingForApp() || post("open", "wrong", "", pid) != 403 || post("open", "demo", "http://localhost", pid) != 403 {
		t.Fatal("不应接受未授权的桌面会话")
	}
	if post("open", "demo", "", pid) != 200 || h.waitingForApp() {
		t.Fatal("未登记进程")
	}
	s := h.app.Load()
	if post("open", "demo", "", pid) != 200 || h.app.Load() != s || h.sb.running() {
		t.Fatal("重复打开不应重启内核")
	}
	if post("close", "demo", "", pid+1) != 200 || h.app.Load() != s {
		t.Fatal("旧进程不能关闭新会话")
	}
	if post("close", "demo", "", pid) != 200 || !h.waitingForApp() || s.ctx.Err() == nil {
		t.Fatal("退出未清理会话")
	}
	if _, err := h.resume(); err == nil {
		t.Fatal("退出后不允许从旧状态页重新接管网络")
	}
	if sm := h.safeMode(); sm == nil || sm.Reason != "手动暂停" {
		t.Fatal("退出改变了暂停原因")
	}
	os.Remove(h.p.SafeFile())
	h.superviseTick()
	if h.sb.running() || h.safeMode() != nil {
		t.Fatal("桌面未打开时应保持空闲")
	}
}

func TestDesktopCrash(t *testing.T) {
	if os.Getenv("NEU_TEST_DESKTOP_CHILD") == "1" {
		time.Sleep(time.Minute)
		return
	}
	h := pausedDesktop(t)
	cmd := exec.Command(os.Args[0], "-test.run=^TestDesktopCrash$")
	cmd.Env = append(os.Environ(), "NEU_TEST_DESKTOP_CHILD=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	if err := h.openAppSession(cmd.Process.Pid, nil); err != nil {
		t.Fatal(err)
	}
	s := h.app.Load()
	h.ctl.Lock()
	cmd.Process.Kill()
	cmd.Wait()
	if waitFor(s.ctx, 4*time.Second) {
		h.ctl.Unlock()
		t.Fatal("进程退出应中断自检")
	}
	h.ctl.Unlock()
	for end := time.Now().Add(3 * time.Second); h.app.Load() != nil && time.Now().Before(end); {
		time.Sleep(10 * time.Millisecond)
	}
	if h.app.Load() != nil {
		t.Fatal("进程退出后未清理")
	}
}
