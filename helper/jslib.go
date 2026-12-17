package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/dop251/goja"
)

// ---------- 在助手里运行面板的生成器 ----------
// 订阅后台更新、打开 App 时应用待应用的改动，都要在没有浏览器的情况下生成配置。用 goja 运行已安装的
// panel/lib/*.js：和面板是同一份代码，随面板一起更新。goja 不支持 import / export，按 lib 的写法改成函数作用域；
// 认不出的 export 直接报错，免得悄悄生成错的配置。

var (
	reImportDefault = regexp.MustCompile(`(?m)^import\s+(\w+)\s+from\s+"\./([\w.-]+)";?`)
	reImportNamed   = regexp.MustCompile(`(?ms)^import\s*\{([^}]*)\}\s*from\s+"\./([\w.-]+)";?`)
	reExportDecl    = regexp.MustCompile(`(?m)^export\s+(async\s+function\*?|function\*?|const|let|var|class)\s+(\w+)`)
	reExportDefault = regexp.MustCompile(`(?m)^export\s+default\s+(\w+);?`)
	reExportList    = regexp.MustCompile(`(?ms)^export\s*\{([^}]*)\};?`)
	reExportOther   = regexp.MustCompile(`(?m)^(import|export)\b`)
)

// 被依赖的在前
var jsLibOrder = []string{"js-yaml.mjs", "groups.js", "convert.js", "subscription.js", "build.js", "profile.js"}

func names(list string, f func(a, b string) string) []string {
	var out []string
	for _, x := range strings.Split(list, ",") {
		if p := strings.Fields(x); len(p) == 1 {
			out = append(out, f(p[0], p[0]))
		} else if len(p) == 3 && p[1] == "as" {
			out = append(out, f(p[0], p[2]))
		}
	}
	return out
}

func moduleScript(name, src string) (string, error) {
	var exports []string
	src = reImportDefault.ReplaceAllString(src, `const $1 = __m["$2"].default;`)
	src = reImportNamed.ReplaceAllStringFunc(src, func(s string) string {
		m := reImportNamed.FindStringSubmatch(s)
		return fmt.Sprintf(`const { %s } = __m[%q];`, strings.Join(names(m[1], func(a, b string) string {
			if a == b {
				return a
			}
			return a + ": " + b
		}), ", "), m[2])
	})
	src = reExportDecl.ReplaceAllStringFunc(src, func(s string) string {
		m := reExportDecl.FindStringSubmatch(s)
		exports = append(exports, m[2]+": "+m[2])
		return m[1] + " " + m[2]
	})
	src = reExportDefault.ReplaceAllStringFunc(src, func(s string) string {
		exports = append(exports, "default: "+reExportDefault.FindStringSubmatch(s)[1])
		return ""
	})
	src = reExportList.ReplaceAllStringFunc(src, func(s string) string {
		exports = append(exports, names(reExportList.FindStringSubmatch(s)[1], func(a, b string) string { return b + ": " + a })...)
		return ""
	})
	if reExportOther.MatchString(src) {
		return "", fmt.Errorf("%s 有认不出的 import / export 写法", name)
	}
	return fmt.Sprintf("__m[%q] = (function () {\n%s\nreturn { %s };\n})();\n", name, src, strings.Join(exports, ", ")), nil
}

// lib 用到、goja 没有的浏览器全局。URL 只实现 subscription.js 用到的部分，和浏览器一致的地方：用户名密码与 #
// 后面保留原样编码、主机名小写、http 的 80 端口算默认；查询参数 + 当空格、按 %XX 解码
const jsShim = `
if (!Object.hasOwn) Object.hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
class TextDecoder { decode(u) { return __utf8(Array.from(u || [])); } }
const __dec = (s) => s.replace(/\+/g, " ").replace(/(%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
class URLSearchParams {
  constructor(q = "") {
    this._l = [];
    for (const part of String(q).replace(/^\?/, "").split("&")) {
      if (!part) continue;
      const i = part.indexOf("=");
      this._l.push(i < 0 ? [__dec(part), ""] : [__dec(part.slice(0, i)), __dec(part.slice(i + 1))]);
    }
  }
  get(k) { const e = this._l.find((x) => x[0] === k); return e ? e[1] : null; }
  has(k) { return this._l.some((x) => x[0] === k); }
  entries() { return this._l[Symbol.iterator](); }
  [Symbol.iterator]() { return this._l[Symbol.iterator](); }
}
class URL {
  constructor(s) {
    const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#[^]*)?$/i.exec(String(s).trim());
    if (!m) throw new TypeError("Invalid URL");
    const auth = m[2], at = auth.lastIndexOf("@"), info = at < 0 ? "" : auth.slice(0, at), hp = auth.slice(at + 1), ci = info.indexOf(":");
    this.protocol = m[1].toLowerCase() + ":";
    this.username = ci < 0 ? info : info.slice(0, ci);
    this.password = ci < 0 ? "" : info.slice(ci + 1);
    let host = hp, port = "";
    if (hp.startsWith("[")) { const j = hp.indexOf("]"); if (j < 0) throw new TypeError("Invalid URL"); host = hp.slice(0, j + 1); port = hp.slice(j + 2); }
    else { const k = hp.lastIndexOf(":"); if (k >= 0) { host = hp.slice(0, k); port = hp.slice(k + 1); } }
    if (!host || (port && !/^\d+$/.test(port))) throw new TypeError("Invalid URL");
    this.hostname = host.toLowerCase();
    this.port = port === "" || (this.protocol === "http:" && Number(port) === 80) ? "" : String(Number(port));
    this.pathname = m[3] || "/";
    this.search = m[4] && m[4] !== "?" ? m[4] : "";
    this.hash = m[5] && m[5] !== "#" ? m[5].replace(/ /g, "%20") : "";
    this.searchParams = new URLSearchParams(this.search);
  }
}
`

type jsLib struct{ vm *goja.Runtime }

// 每次用新建一个（goja 不能多线程共用），加载约几十毫秒
func loadJS(dir string) (*jsLib, error) {
	vm := goja.New()
	vm.Set("atob", func(s string) (string, error) {
		b, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			return "", err
		}
		r := make([]rune, len(b)) // 和浏览器一样：每个字节一个字符，再由 TextDecoder 按 UTF-8 解
		for i, c := range b {
			r[i] = rune(c)
		}
		return string(r), nil
	})
	vm.Set("__utf8", func(b []byte) string {
		if !utf8.Valid(b) {
			return strings.ToValidUTF8(string(b), "�")
		}
		return string(b)
	})
	if _, err := vm.RunString(jsShim); err != nil {
		return nil, err
	}
	vm.Set("__m", vm.NewObject())
	for _, f := range jsLibOrder {
		b, err := os.ReadFile(filepath.Join(dir, f))
		if err != nil {
			return nil, fmt.Errorf("面板生成器缺少 %s（更新到一半？）", f)
		}
		s, err := moduleScript(f, string(b))
		if err != nil {
			return nil, err
		}
		if _, err := vm.RunScript(f, s); err != nil {
			return nil, fmt.Errorf("加载 %s：%v", f, err)
		}
	}
	return &jsLib{vm}, nil
}

// 运行 body（能用 a = 参数数组、P = profile.js 的导出），结果按 JSON 解到 out。10 秒没算完就中断
func (j *jsLib) call(body string, out any, args ...any) error {
	in, err := json.Marshal(args)
	if err != nil {
		return err
	}
	j.vm.Set("__args", string(in))
	t := time.AfterFunc(10*time.Second, func() { j.vm.Interrupt("超时") })
	defer t.Stop()
	v, err := j.vm.RunString(`(() => { const a = JSON.parse(__args), P = __m["profile.js"]; return JSON.stringify((() => {` + body + `})()); })()`)
	if err != nil {
		return err
	}
	return json.Unmarshal([]byte(v.String()), out)
}

func (h *Helper) panelLib() string {
	dir := h.conf().UI
	if dir == "" {
		dir = h.p.Panel()
	}
	return filepath.Join(dir, "lib")
}
