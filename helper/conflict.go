package main

import (
	"net"
	"net/netip"
	"strings"
	"time"
)

// ---------- 与其他代理软件的冲突 ----------
// 硬冲突（端口被占、别的 TUN 接管了默认出口）会让两个内核抢网络，这时不启动内核，只记在内存里：
// 不写安全模式文件，用户关掉冲突软件后「重新检测」或下次打开 App 就能直接用。
// 软提示（系统代理指向别的软件、别的客户端在运行）只给面板显示，不拦。

type Conflict struct {
	Since string `json:"since"`
	Ports string `json:"ports,omitempty"` // 被占用的端口
	Tun   string `json:"tun,omitempty"`   // 接管默认出口的 TUN 网卡
}

func (c *Conflict) reason() string {
	var parts []string
	if c.Ports != "" {
		parts = append(parts, "端口被占用："+c.Ports)
	}
	if c.Tun != "" {
		parts = append(parts, "其他 TUN 网卡："+c.Tun)
	}
	return strings.Join(parts, "；")
}

// App 报告的当前用户环境：系统代理按用户设置，以 root / SYSTEM 运行的助手看不准，由 App 读了交来
type appEnv struct {
	SystemProxy string   `json:"system_proxy,omitempty"` // host:port，没开就是空
	Clients     []string `json:"clients,omitempty"`      // 正在运行的其他代理客户端
}

func parseEnv(body obj) *appEnv {
	e := &appEnv{SystemProxy: getStr(body, "system_proxy")}
	if len(e.SystemProxy) > 200 {
		e.SystemProxy = e.SystemProxy[:200]
	}
	for _, x := range getList(body, "clients") {
		if s, ok := x.(string); ok && s != "" && len(e.Clients) < 16 {
			if len(s) > 64 {
				s = s[:64]
			}
			e.Clients = append(e.Clients, s)
		}
	}
	return e
}

// 只在本机 sing-box 停止时调用：这时任何占着端口、接管默认出口的都不是自己。测试里替换掉，不碰真实网络
var detectConflict = func(c *Conf) *Conflict {
	x := &Conflict{Ports: busyPorts(listenPorts(c.Raw)), Tun: foreignTun()}
	if x.Ports == "" && x.Tun == "" {
		return nil
	}
	x.Since = stamp()
	return x
}

// 向公网地址做一次 UDP「连接」（不发包），看系统按路由表选的出口地址落在哪块网卡上。
// Clash、sing-box 的 auto_route 都不改默认路由本身，而是加更细的路由，所以要按具体地址问
func foreignTun() string {
	for _, target := range []string{"1.1.1.1:53", "[2400:3200::1]:53"} {
		conn, err := net.Dial("udp", target)
		if err != nil {
			continue
		}
		la, _ := conn.LocalAddr().(*net.UDPAddr)
		conn.Close()
		if la == nil {
			continue
		}
		ip, ok := netip.AddrFromSlice(la.IP)
		if !ok {
			continue
		}
		if name := tunOwning(ip.Unmap()); name != "" {
			return name
		}
	}
	return ""
}

// 有冲突就不启动内核。调用方持有 ctl，且桌面会话存在、不在安全模式
func (h *Helper) startOrBlock() error {
	if c := detectConflict(h.conf()); c != nil {
		if old := h.conflict.Load(); old == nil || old.reason() != c.reason() {
			logf("检测到冲突，暂不启动内核：%s", c.reason())
		}
		h.conflict.Store(c)
		return nil
	}
	h.conflict.Store(nil)
	h.restarts, h.fails, h.offline = nil, 0, 0
	h.firstCheck = true
	h.lastWatch = time.Time{}
	h.serverChecked.Store(false)
	if err := h.sb.start(); err != nil {
		h.enterSafeMode("sing-box 启动失败：" + err.Error())
		return err
	}
	return nil
}

// 用户关掉冲突软件后点「重新检测」：冲突消失就启动内核
func (h *Helper) recheck() (obj, error) {
	if h.noSB {
		return nil, bad("开发调试模式（--no-singbox）不能启动内核")
	}
	h.ctl.Lock()
	defer h.ctl.Unlock()
	if h.waitingForApp() {
		return nil, bad("请先打开桌面 App")
	}
	if h.safeMode() != nil {
		return nil, bad("已暂停，请手动启用")
	}
	if h.conflict.Load() == nil {
		return obj{"ok": true, "conflict": nil}, nil
	}
	if err := h.startOrBlock(); err != nil {
		return nil, bad("sing-box 启动失败：%v", err)
	}
	if c := h.conflict.Load(); c != nil {
		return nil, bad("仍有冲突：%s", c.reason())
	}
	if s := h.app.Load(); s != nil {
		go h.applyPendingSoon(s)
	}
	logf("冲突已解除，内核已启动")
	return obj{"ok": true, "conflict": nil}, nil
}

// 未登记桌面会话、代理冲突、手动暂停和故障保护时，保存配置均不能接管网络。
func (h *Helper) idle() bool {
	return h.waitingForApp() || h.conflict.Load() != nil || h.safeMode() != nil
}
