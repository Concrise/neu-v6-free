package main

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"time"
)

// ---------- 订阅后台更新、打开 App 时应用 ----------
// 订阅按面板里设的间隔（默认 12 小时）在后台下载；节点有变化只标记「待应用」，不在用着的时候重启内核断网，
// 下次打开 App（内核本来就要启动）时自动应用，照常检查、连不上就换回。下载失败保留旧节点，过 1 小时再试。
// 面板也会改设置：设置带版本号 rev，各自读改写，版本对不上的保存被拒（409），面板重新读取。

var errProfileConflict = errors.New("设置刚在别处更新过，请重新读取")

func (h *Helper) readProfile() (obj, error) {
	b, err := os.ReadFile(h.p.Profile())
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var o obj
	if err := json.Unmarshal(b, &o); err != nil || o == nil {
		return nil, bad("设置文件格式不对")
	}
	return o, nil
}

// 调用方持有 profMu。版本号在文件现有的基础上加一
func (h *Helper) writeProfileLocked(o obj) (int, error) {
	cur, _ := h.readProfile()
	rev := int(getNum(cur, "rev")) + 1
	o["rev"] = rev
	if err := writeAtomic(h.p.Profile(), marshal(o), 0o600); err != nil {
		return 0, err
	}
	protect(h.p.Profile())
	return rev, nil
}

// 面板保存（PUT /profile）。旧面板不带 rev，不检查
func (h *Helper) saveProfile(text []byte) (int, error) {
	var o obj
	if json.Unmarshal(text, &o) != nil || o == nil {
		return 0, bad("设置的格式不对")
	}
	h.profMu.Lock()
	defer h.profMu.Unlock()
	if rev, ok := o["rev"]; ok {
		cur, _ := h.readProfile()
		if n, _ := rev.(float64); cur != nil && int(n) != int(getNum(cur, "rev")) {
			return 0, errProfileConflict
		}
	}
	return h.writeProfileLocked(o)
}

func (h *Helper) subUpdater() {
	for d := 2 * time.Minute; ; d = 10 * time.Minute {
		time.Sleep(d)
		names, err := h.updateSubs(time.Now())
		if err != nil {
			logf("订阅自动更新：%v", err)
		} else if len(names) > 0 {
			logf("订阅自动更新：%s 有变化，下次打开 App 时应用", strings.Join(names, "、"))
		}
	}
}

type fetchedSub struct {
	ID    string `json:"id,omitempty"`
	URL   string `json:"url"`
	OK    bool   `json:"ok"`
	R     obj    `json:"r,omitempty"`
	Error string `json:"error,omitempty"`
}

// 更新到时间的订阅，返回节点有变化的订阅名。下载时不持锁；写回前重新读一次设置，期间面板的改动不会丢
func (h *Helper) updateSubs(now time.Time) ([]string, error) {
	p, err := h.readProfile()
	if err != nil || p == nil {
		return nil, err
	}
	js, err := loadJS(h.panelLib())
	if err != nil {
		return nil, err
	}
	var due []struct {
		ID  string `json:"id"`
		URL string `json:"url"`
	}
	if err := js.call(`return P.dueSubscriptions(a[0], new Date(a[1])).map((s) => ({ id: s.id, url: s.url }));`, &due, p, now.UnixMilli()); err != nil {
		return nil, err
	}
	if len(due) == 0 {
		return nil, nil
	}
	var results []fetchedSub
	for _, d := range due {
		r, err := fetchSubscription(d.URL)
		f := fetchedSub{ID: d.ID, URL: d.URL, OK: err == nil, R: r}
		if err != nil {
			f.Error = err.Error()
		}
		results = append(results, f)
	}
	h.profMu.Lock()
	defer h.profMu.Unlock()
	cur, err := h.readProfile()
	if err != nil || cur == nil {
		return nil, err
	}
	var res struct {
		Profile obj      `json:"profile"`
		Names   []string `json:"names"`
	}
	if err := js.call(`const p = a[0], names = P.mergeFetched(p, a[1], new Date(a[2])); return { profile: p, names };`, &res, cur, results, now.UnixMilli()); err != nil {
		return nil, err
	}
	if _, err := h.writeProfileLocked(res.Profile); err != nil {
		return nil, err
	}
	return res.Names, nil
}

// 按 profile.json 生成配置并安装（和面板点「应用」相同：检查、启动、连不上换回）。成功后清掉待应用
func (h *Helper) applyProfile() error {
	p, err := h.readProfile()
	if err != nil || p == nil {
		return err
	}
	js, err := loadJS(h.panelLib())
	if err != nil {
		return err
	}
	var g struct {
		Config   string `json:"config"`
		Panel    string `json:"panel"`
		RuleSets obj    `json:"rule_sets"`
	}
	if err := js.call(`const g = P.generate(a[0], a[1]); return { config: JSON.stringify(g.config), panel: JSON.stringify(g.panel), rule_sets: g.rule_sets };`,
		&g, p, h.installDefaults()); err != nil {
		return err
	}
	if _, err := h.applyInline(obj{"config": g.Config, "panel": g.Panel, "rule_sets": g.RuleSets}); err != nil {
		return err
	}
	h.profMu.Lock()
	defer h.profMu.Unlock()
	if cur, _ := h.readProfile(); cur != nil && getNum(cur, "rev") == getNum(p, "rev") { // 期间又改过就留着待应用
		cur["pending"] = false
		_, err = h.writeProfileLocked(cur)
	}
	return err
}

// 打开 App、内核起来后：有待应用的改动（后台更新的订阅、没点「应用」的修改）就应用。会话结束就不做了
func (h *Helper) applyPendingSoon(s *appSession) {
	if !waitFor(s.ctx, 3*time.Second) {
		return
	}
	p, err := h.readProfile()
	if err != nil || p == nil || p["pending"] != true {
		return
	}
	if err := h.applyProfile(); err != nil {
		logf("应用待应用的设置失败：%v", err)
		return
	}
	logf("已应用待应用的设置")
}
