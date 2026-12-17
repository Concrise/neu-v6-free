package main

import (
	"net/netip"
	"os"
	"path/filepath"
	"testing"
)

func TestMacTunReady(t *testing.T) {
	owner := func(ip netip.Addr) string {
		if ip.String() == "172.19.0.1" || ip.String() == "2001:db8:6e75::1" {
			return "utun8"
		}
		return ""
	}
	tun := obj{"type": "tun"}
	raw := obj{"inbounds": []any{obj{"type": "mixed"}}}
	if !macTunReady(raw, owner) {
		t.Fatal("无 TUN 配置不应等待网卡")
	}
	raw["inbounds"] = []any{tun}
	for _, tc := range []struct {
		address any
		name    string
		want    bool
	}{
		{nil, "", false},
		{"172.19.0.2/30", "", false},
		{[]any{"172.19.0.1/30", "2001:db8:6e75::1/126"}, "", true},
		{"2001:db8:6e75::1/126", "utun8", true},
		{"172.19.0.1/30", "utun7", false},
		{"invalid", "", false},
	} {
		tun["address"], tun["interface_name"] = tc.address, tc.name
		if macTunReady(raw, owner) != tc.want {
			t.Errorf("TUN 判断错误 %v", tc)
		}
	}
}

func TestActivateMacApp(t *testing.T) {
	d := t.TempDir()
	old, dest, tmp := filepath.Join(d, "old"), filepath.Join(d, "app"), filepath.Join(d, "new")
	if err := os.Mkdir(old, 0755); err != nil {
		t.Fatal(err)
	}
	if err := activateApp(tmp, dest, old); err == nil || !exists(dest) || exists(old) {
		t.Fatal("新版缺失时应还原旧版")
	}
	if err := os.Rename(dest, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(tmp, 0755); err != nil {
		t.Fatal(err)
	}
	if err := activateApp(tmp, dest, old); err != nil || !exists(dest) || exists(tmp) || exists(old) {
		t.Fatal("新版应就位并清理旧版", err)
	}
}
