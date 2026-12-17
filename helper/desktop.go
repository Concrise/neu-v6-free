package main

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"
)

// 桌面版只在 App 存活期间运行内核。把安装类型记在磁盘上，避免移走 App 后
// 下次启动误当成纯命令行安装。运行中的会话只留在内存，助手重启后由 App 重新登记。
func desktopInstall(p Paths, port int) bool {
	marker := filepath.Join(p.Var, "desktop")
	if exists(marker) {
		return true
	}
	if port != 9091 || !exists(appExe(p)) {
		return false
	}
	if err := os.WriteFile(marker, nil, 0o644); err != nil {
		logf("记录桌面安装失败：%v", err)
	}
	return true
}

type appSession struct {
	pid    int
	start  int64
	ctx    context.Context
	cancel context.CancelFunc
	env    atomic.Pointer[appEnv]
}

func (h *Helper) waitingForApp() bool {
	s := h.app.Load()
	return h.desktop && (s == nil || s.ctx.Err() != nil)
}

func (h *Helper) networkContext() context.Context {
	if s := h.app.Load(); s != nil {
		return s.ctx
	}
	return context.Background()
}

// 打开 App 不清除手动暂停或故障保护。重复请求不重启内核，只更新 App 报告的环境。
// 端口被占或别的 TUN 在工作时不启动内核，也不进安全模式，见 conflict.go
func (h *Helper) openAppSession(pid int, env *appEnv) error {
	h.ctl.Lock()
	defer h.ctl.Unlock()
	start := processStart(pid)
	if start == 0 {
		return bad("找不到桌面进程")
	}
	if old := h.app.Load(); old != nil {
		if old.pid == pid && old.start == start && old.ctx.Err() == nil {
			if env != nil {
				old.env.Store(env)
			}
			return nil
		}
		return bad("上一个桌面会话尚未结束")
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &appSession{pid: pid, start: start, ctx: ctx, cancel: cancel}
	if env != nil {
		s.env.Store(env)
	}
	h.app.Store(s)
	go h.watchApp(s)
	if h.safeMode() != nil {
		return nil
	}
	err := h.startOrBlock()
	if err == nil && h.conflict.Load() == nil {
		go h.applyPendingSoon(s)
	}
	return err
}

// 同时检查进程创建时间，避免 PID 复用。系统休眠、菜单展开及界面卡顿不会误判为退出。
func (h *Helper) watchApp(s *appSession) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-t.C:
			if processStart(s.pid) != s.start {
				h.closeAppSession(s)
				return
			}
		}
	}
}

func (h *Helper) closeAppSession(s *appSession) {
	s.cancel() // 先中断占用 ctl 的网络自检
	h.ctl.Lock()
	defer h.ctl.Unlock()
	if h.app.Load() != s {
		return
	}
	h.sb.stop()
	restoreWeakHost(h.p)
	h.conflict.Store(nil)
	h.app.Store(nil)
	logf("桌面程序已退出，停止免流")
}

func waitFor(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}
