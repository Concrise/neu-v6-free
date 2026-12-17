// 「校园网 v6 免流」的 Mac 外壳：一个窗口（里面是本地助手提供的面板 http://127.0.0.1:9091/ui）+ 菜单栏图标
// （运行状态、暂停 / 重新启用、今天的流量）。真正干活的是 sing-box 和本地助手（root 服务），
// 助手只在 App 存活期间运行 sing-box。
// 编译：cli.js --package 用 swiftc 编出 arm64 + x86_64 合成通用二进制（见 cli.js 的 macApp），最低 macOS 13。
import AppKit
import CFNetwork
import ServiceManagement
import WebKit

// WKWebView 自己接收鼠标事件，不能靠 isMovableByWindowBackground 拖动窗口。
// 顶部覆盖一条原生视图，把拖动交还给系统；红黄绿按钮仍由 NSWindow 处理。
final class WindowDragArea: NSView {
    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 { window?.performZoom(nil) }
        else { window?.performDrag(with: event) }
    }
}

let titleBarScript = """
    (() => {
      const init = () => {
        document.documentElement.classList.add('mac-titlebar');
        const st = document.createElement('style');
        st.textContent = `
          html.mac-titlebar body { padding-top: 32px !important; box-sizing: border-box; }
          html.mac-titlebar .app { min-height: calc(100vh - 32px) !important; }
          @media (min-width: 861px) { html.mac-titlebar nav { top: 32px !important; height: calc(100vh - 32px) !important; } }
          #mac-titlebar { position: fixed; top: 0; left: 0; right: 0; height: 32px; z-index: 2147483000; pointer-events: none; }
        `;
        document.head.append(st);
        const bar = document.createElement('div');
        bar.id = 'mac-titlebar';
        document.body.append(bar);
        let queued = false;
        const paint = () => {
          queued = false;
          let bg = getComputedStyle(document.body).backgroundColor;
          if (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') bg = 'Canvas';
          const nav = document.querySelector('.app:not(.bare) > nav');
          if (nav && nav.offsetHeight > innerHeight / 2) {
            const n = getComputedStyle(nav), w = nav.offsetWidth;
            bar.style.background = `linear-gradient(to right, ${n.backgroundColor} ${w - 1}px, ${n.borderRightColor} ${w - 1}px ${w}px, ${bg} ${w}px)`;
          } else bar.style.background = nav ? getComputedStyle(nav).backgroundColor : bg;
        };
        const later = () => { if (!queued) { queued = true; requestAnimationFrame(paint); } };
        new MutationObserver(later).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
        addEventListener('resize', later);
        matchMedia('(prefers-color-scheme: dark)').addEventListener('change', later);
        paint();
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
    })();
    """

let HELPER = URL(string: "http://127.0.0.1:9091/")!
// 面板由助手提供：内核停着（未启动、暂停、冲突）也能打开
let PANEL = URL(string: "ui/", relativeTo: HELPER)!.absoluteURL
let SHOW_NOTE = Notification.Name("io.github.concrise.neu-v6-free.show")

/// 本地助手写的面板密钥（root:admin 640，管理员账户能读）。读不到就让面板自己要密钥
func panelSecret() -> String? {
    var dirs = ["/usr/local/etc/neu-v6-free"]
    if let more = try? FileManager.default.contentsOfDirectory(atPath: "/usr/local/etc") {
        // 兼容改名安装，只读取带本项目助手面板的目录。
        dirs += more.sorted().map { "/usr/local/etc/" + $0 }.filter {
            FileManager.default.fileExists(atPath: $0 + "/panel/groups.json")
        }
    }
    for d in dirs {
        if let s = try? String(contentsOfFile: d + "/panel-secret", encoding: .utf8) {
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { return t }
        }
    }
    return nil
}

/// 本机请求不走任何代理
let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.connectionProxyDictionary = [:]
    c.timeoutIntervalForRequest = 4
    return URLSession(configuration: c)
}()

func getJSON(_ path: String, _ done: @escaping ([String: Any]?) -> Void) {
    session.dataTask(with: URL(string: path, relativeTo: HELPER)!) { data, resp, _ in
        let ok = (resp as? HTTPURLResponse)?.statusCode == 200
        let obj = ok ? data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } : nil
        DispatchQueue.main.async { done(obj) }
    }.resume()
}

func bytes(_ n: Double) -> String {
    ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file)
}

/// 助手 /health 的结果
struct Status {
    var helper = false  // 助手有没有响应
    var singbox = false
    var tunReady = false
    var safeReason: String?  // 不为空 = 已暂停（安全模式）
    var conflict: String?  // 不为空 = 端口或别的 TUN 冲突，内核等用户处理
    var fallback: String?  // 连不上免流服务器时，原来选的入口
    var version = ""
    var latest: String?  // 有新版本时的版本号

    init() {}
    init(_ h: [String: Any]) {
        helper = true
        singbox = h["singbox"] as? Bool ?? false
        tunReady = h["tun"] as? Bool ?? singbox
        if let s = h["safe_mode"] as? [String: Any] { safeReason = s["reason"] as? String ?? "已暂停" }
        if let f = h["server_fallback"] as? [String: Any] { fallback = f["previous"] as? String ?? "" }
        if let c = h["conflict"] as? [String: Any] {
            conflict = [(c["ports"] as? String).map { "端口占用 " + $0 }, (c["tun"] as? String).map { "其他 TUN " + $0 }]
                .compactMap { $0 }.joined(separator: "、")
        }
        version = h["version"] as? String ?? ""
        if let u = h["update"] as? [String: Any], u["available"] as? Bool == true { latest = u["latest"] as? String }
    }

    var running: Bool { helper && singbox && tunReady && safeReason == nil && conflict == nil }
}

final class App: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate,
    WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler
{
    var item: NSStatusItem!
    var window: NSWindow?
    var web: WKWebView!
    var status = Status()
    var today: [String: Any]?
    var busy: String?  // 正在暂停 / 重新启用时显示在菜单第一行
    enum Page { case none, panel, error }
    var shown = Page.none  // 窗口里现在是什么
    var polled = false  // 第一次状态检查回来之前窗口先空着，免得闪一下出错页
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""

    var sessionOpened = false
    var opening = false
    var quitting = false
    var relaunching = false
    var sessionSecret: String?
    var injectedSecret: String?
    var sentEnv: [String: AnyHashable]?

    /// 当前用户的代理环境，交给助手判断冲突（助手以 root 运行，看不准用户的系统代理）。
    /// 端口占用、别的 TUN 由助手自己查；这里只报告系统代理和正在运行的其他客户端，不拦启动
    func currentEnv() -> [String: AnyHashable] {
        let clients = NSWorkspace.shared.runningApplications.compactMap { $0.localizedName }.filter {
            let name = $0.lowercased()
            return ["clash", "flclash", "v2ray", "surge", "shadowrocket", "mihomo", "nekoray", "sing-box", "hiddify", "stash"].contains { name.hasPrefix($0) }
        }
        var env: [String: AnyHashable] = ["clients": Array(Set(clients)).sorted()]
        let p = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any] ?? [:]
        for k in ["HTTPS", "HTTP", "SOCKS"] where p[k + "Enable"] as? Int == 1 {
            if let host = p[k + "Proxy"] as? String, let port = p[k + "Port"] as? Int {
                env["system_proxy"] = "\(host):\(port)"
                break
            }
        }
        if env["system_proxy"] == nil && p["ProxyAutoConfigEnable"] as? Int == 1 { env["system_proxy"] = "PAC" }
        return env
    }

    func appSession(_ action: String, _ done: @escaping (Int) -> Void) {
        guard let secret = sessionSecret ?? panelSecret() else { done(403); return }
        var req = URLRequest(url: URL(string: "app/" + action, relativeTo: HELPER)!)
        req.httpMethod = "POST"
        req.timeoutInterval = 22
        var body: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier]
        if action == "open" {
            let env = currentEnv()
            body["env"] = env
            sentEnv = env
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        req.setValue("Bearer " + secret, forHTTPHeaderField: "Authorization")
        session.dataTask(with: req) { _, resp, _ in
            DispatchQueue.main.async { done((resp as? HTTPURLResponse)?.statusCode ?? 0) }
        }.resume()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if relaunching || !sessionOpened { return .terminateNow }
        if quitting { return .terminateLater }
        quitting = true
        busy = "正在恢复普通网络……"
        DispatchQueue.main.async {
            self.appSession("close") { _ in sender.reply(toApplicationShouldTerminate: true) }
        }
        return .terminateLater
    }

    // MARK: 启动

    func applicationDidFinishLaunching(_ n: Notification) {
        // 已经开着一个：让它把窗口拿出来，自己退出
        let me = ProcessInfo.processInfo.processIdentifier
        if NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
            .contains(where: { $0.processIdentifier != me })
        {
            DistributedNotificationCenter.default().postNotificationName(SHOW_NOTE, object: nil, deliverImmediately: true)
            exit(0)
        }
        DistributedNotificationCenter.default().addObserver(
            forName: SHOW_NOTE, object: nil, queue: .main) { [weak self] _ in self?.showWindow() }

        NSApp.mainMenu = mainMenu()
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = icon(.problem)
        item.button?.toolTip = "校园网 v6 免流"
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu

        poll()
        Timer.scheduledTimer(withTimeInterval: 4, repeats: true) { [weak self] _ in self?.poll() }

        // 开机自动启动时只放菜单栏图标；用户自己打开时直接给窗口
        let ev = NSAppleEventManager.shared().currentAppleEvent
        let asLoginItem = ev?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
        if !asLoginItem && !CommandLine.arguments.contains("--background") { showWindow() }
    }

    func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWindow()
        return false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { false }

    // MARK: 状态

    func poll() {
        guard !quitting && !opening else { return }
        getJSON("health") { [weak self] h in
            guard let self, !self.quitting, !self.opening else { return }
            if h?["waiting_for_app"] as? Bool == true {
                self.opening = true
                self.appSession("open") { code in
                    guard !self.quitting else { return }
                    if code == 403 {
                        let a = NSAlert()
                        a.messageText = "请输入面板密钥以启动"
                        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
                        a.accessoryView = field
                        a.addButton(withTitle: "启动")
                        a.addButton(withTitle: "退出")
                        if a.runModal() != .alertFirstButtonReturn { NSApp.terminate(nil); return }
                        self.sessionSecret = field.stringValue
                        if self.window != nil {
                            self.window?.orderOut(nil)
                            self.window = nil
                            self.showWindow()
                        }
                    }
                    self.opening = false
                    if code == 200 { self.sessionOpened = true; self.poll() }
                }
                return
            }
            self.status = h.map(Status.init) ?? Status()
            self.polled = true
            // 系统代理、其他客户端变了：同一会话再报告一次（助手不重启内核）
            if self.sessionOpened && self.currentEnv() != self.sentEnv { self.appSession("open") { _ in } }
            self.item.button?.image = self.icon(self.status.running ? .on : (self.status.safeReason != nil ? .paused : .problem))
            // 重装或更换密钥后，已打开的窗口也要重新登录。
            let changed = self.status.helper && self.syncPanelSecret()
            if self.window?.isVisible == true && (changed || self.wanted != self.shown) { self.load() }
            else if changed { self.shown = .none }
            self.relaunchIfUpdated()
        }
        getJSON("traffic") { [weak self] t in
            let f = DateFormatter()
            f.dateFormat = "yyyy-MM-dd"
            self?.today = (t?["days"] as? [String: Any])?[f.string(from: Date())] as? [String: Any]
        }
    }

    /// 一键更新换掉了磁盘上的 App：重新打开自己，用上新版
    func relaunchIfUpdated() {
        let plist = Bundle.main.bundleURL.appendingPathComponent("Contents/Info.plist")
        guard let d = NSDictionary(contentsOf: plist), let v = d["CFBundleShortVersionString"] as? String,
            v != version
        else { return }
        let bg = window?.isVisible == true ? "" : " --args --background"
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "sleep 1; /usr/bin/open \"$0\"\(bg)", Bundle.main.bundlePath]
        do { try p.run() } catch { return }
        relaunching = true
        NSApp.terminate(nil)
    }

    enum Look { case on, paused, problem }

    /// 菜单栏图标：运行中是实心的「v6」，暂停是空心的，出问题是感叹号（都是模板图，跟随深浅色）
    func icon(_ look: Look) -> NSImage {
        if look == .problem {
            let i = NSImage(systemSymbolName: "exclamationmark.triangle", accessibilityDescription: "有问题")!
            i.isTemplate = true
            return i
        }
        let img = NSImage(size: NSSize(width: 22, height: 16), flipped: false) { r in
            let box = NSBezierPath(roundedRect: r.insetBy(dx: 1, dy: 1.5), xRadius: 3.5, yRadius: 3.5)
            let text = NSAttributedString(string: "v6", attributes: [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .heavy), .foregroundColor: NSColor.black,
            ])
            let s = text.size()
            let at = NSPoint(x: (r.width - s.width) / 2, y: (r.height - s.height) / 2 + 0.5)
            NSColor.black.set()
            if look == .on {
                box.fill()
                NSGraphicsContext.current?.compositingOperation = .destinationOut
                text.draw(at: at)
            } else {
                box.lineWidth = 1.2
                box.stroke()
                text.draw(at: at)
            }
            return true
        }
        img.isTemplate = true
        img.accessibilityDescription = look == .on ? "正在免流" : "已暂停"
        return img
    }

    // MARK: 导入

    /// 面板点「检测」：只认助手提供的面板页面。读文件放到后台，结果以事件交回面板
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        let o = m.frameInfo.securityOrigin
        guard m.frameInfo.isMainFrame, o.protocol == "http", o.host == HELPER.host, o.port == HELPER.port ?? 0,
            m.frameInfo.request.url?.absoluteString.hasPrefix(PANEL.absoluteString) == true,
            m.body as? String == "import:scan"
        else { return }
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Importer.scan()
            guard let d = try? JSONSerialization.data(withJSONObject: result), let json = String(data: d, encoding: .utf8) else { return }
            DispatchQueue.main.async {
                guard self.web?.url?.absoluteString.hasPrefix(PANEL.absoluteString) == true else { return }
                self.web?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('neu-import', { detail: \(json) }))")
            }
        }
    }

    // MARK: 菜单栏菜单

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let st = status
        let head: String
        if let b = busy { head = b }
        else if !st.helper { head = "本地助手没有响应（服务没装好，或正在重启）" }
        else if let c = st.conflict { head = "⚠ 冲突：\(c)" }
        else if let r = st.safeReason { head = "⏸ 已暂停：\(r)" }
        else if !st.singbox { head = "sing-box 没有运行" }
        else if !st.tunReady { head = "正在启动 TUN…" }
        else { head = "● 正在免流" }
        info(menu, head)
        if st.running, st.fallback != nil { info(menu, "连不上免流服务器，暂时走「不用服务器」，能连上后自动切回") }
        if st.helper, let t = today {
            let server = (t["server"] as? [String: Any])?.values.compactMap { ($0 as? NSNumber)?.doubleValue }.reduce(0, +) ?? 0
            let v6 = (t["v6"] as? NSNumber)?.doubleValue ?? 0, v4 = (t["v4"] as? NSNumber)?.doubleValue ?? 0
            info(menu, "今天：v6 \(bytes(v6)) · 服务器 \(bytes(server)) · v4（计费）\(bytes(v4))")
        }
        menu.addItem(.separator())
        add(menu, "打开面板", #selector(openPanel), "o")
        let pause = add(menu, st.running ? "暂停（回到普通网络）" : st.conflict != nil ? "重新检测" : "重新启用", #selector(togglePause), "")
        pause.isEnabled = st.helper && busy == nil && (st.running || st.safeReason != nil || !st.singbox)
        if let v = st.latest { add(menu, "有新版本 \(v)，去更新…", #selector(openUpdate), "") }
        menu.addItem(.separator())
        let login = add(menu, "开机时自动打开", #selector(toggleLogin), "")
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        info(menu, "版本 \(st.version.isEmpty ? version : st.version)")
        add(menu, "退出并恢复普通网络", #selector(quit), "q")
    }

    func info(_ menu: NSMenu, _ title: String) {
        let i = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        i.isEnabled = false
        menu.addItem(i)
    }

    @discardableResult
    func add(_ menu: NSMenu, _ title: String, _ sel: Selector, _ key: String) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: sel, keyEquivalent: key)
        i.target = self
        menu.addItem(i)
        return i
    }

    @objc func openPanel() { showWindow() }

    @objc func openUpdate() {
        showWindow()
        if shown == .panel { web.load(URLRequest(url: URL(string: "#/settings/update", relativeTo: PANEL)!)) }
    }

    @objc func quit() { NSApp.terminate(nil) }

    @objc func togglePause() {
        guard let secret = sessionSecret ?? panelSecret() else {
            return alert("读不到面板密钥", "当前账户不是管理员，或者没装好。可以在面板里暂停 / 重新启用。")
        }
        let pausing = status.running
        if pausing {
            let a = NSAlert()
            a.messageText = "暂停免流？"
            a.informativeText = "sing-box 会停下，电脑回到普通网络（v4 计费）。之后在这里点「重新启用」。"
            a.addButton(withTitle: "暂停")
            a.addButton(withTitle: "取消")
            NSApp.activate(ignoringOtherApps: true)
            if a.runModal() != .alertFirstButtonReturn { return }
        }
        let action = pausing ? "pause" : (status.conflict != nil && status.safeReason == nil ? "recheck" : "resume")
        busy = pausing ? "正在暂停……" : action == "recheck" ? "正在检测……" : "正在重新启用……（要十几秒确认能上网）"
        var req = URLRequest(url: URL(string: action, relativeTo: HELPER)!)
        req.httpMethod = "POST"
        req.httpBody = Data()
        req.timeoutInterval = 120
        req.setValue("Bearer " + secret, forHTTPHeaderField: "Authorization")
        session.dataTask(with: req) { data, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let msg = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["error"] as? String
            DispatchQueue.main.async {
                self.busy = nil
                self.poll()
                if code != 200 { self.alert(pausing ? "暂停失败" : action == "recheck" ? "仍有冲突" : "重新启用失败", msg ?? err?.localizedDescription ?? "错误 \(code)") }
            }
        }.resume()
    }

    @objc func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() }
            else { try SMAppService.mainApp.register() }
        } catch {
            alert("没能修改开机启动", error.localizedDescription + "\n可以在「系统设置 → 通用 → 登录项」里手动添加。")
        }
    }

    func alert(_ title: String, _ text: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        NSApp.activate(ignoringOtherApps: true)
        a.runModal()
    }

    // MARK: 窗口

    func showWindow() {
        if window == nil { makeWindow() }
        else if shown != wanted { load() }
        NSApp.setActivationPolicy(.regular)  // 开着窗口时在程序坞里有图标
        window!.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func windowWillClose(_ n: Notification) {
        NSApp.setActivationPolicy(.accessory)  // 关掉窗口后只留菜单栏图标
    }

    @discardableResult
    func syncPanelSecret(force: Bool = false) -> Bool {
        guard let web else { return false }
        let secret = sessionSecret ?? panelSecret()
        guard force || secret != injectedSecret else { return false }
        injectedSecret = secret
        let controller = web.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(
            WKUserScript(source: titleBarScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // 只给助手面板注入密钥，内核端口可能由其他程序占用。
        // 不能只在没存时填：重新安装后密钥换了，存着的旧密钥会让面板先要密钥
        if let s = secret, let js = try? JSONSerialization.data(withJSONObject: [s]),
            let arr = String(data: js, encoding: .utf8)
        {
            let src = """
                if (location.origin === "http://127.0.0.1:9091" && location.pathname.startsWith("/ui/")) {
                  try { localStorage.setItem("neu-secret", \(arr)[0]); } catch (e) {}
                }
                """
            controller.addUserScript(
                WKUserScript(source: src, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        return true
    }

    func makeWindow() {
        let conf = WKWebViewConfiguration()
        conf.userContentController.add(self, name: "neu")
        web = WKWebView(frame: .zero, configuration: conf)
        syncPanelSecret(force: true)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.setValue(false, forKey: "drawsBackground")  // 加载前不闪白

        let w = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        w.title = "校园网 v6 免流"
        w.titleVisibility = .hidden
        w.titlebarAppearsTransparent = true
        w.titlebarSeparatorStyle = .none
        w.minSize = NSSize(width: 720, height: 480)
        w.isReleasedWhenClosed = false
        w.delegate = self
        w.contentView = web
        let drag = WindowDragArea()
        drag.translatesAutoresizingMaskIntoConstraints = false
        web.addSubview(drag)
        NSLayoutConstraint.activate([
            drag.topAnchor.constraint(equalTo: web.topAnchor),
            drag.leadingAnchor.constraint(equalTo: web.leadingAnchor, constant: 80),
            drag.trailingAnchor.constraint(equalTo: web.trailingAnchor),
            drag.heightAnchor.constraint(equalToConstant: 32),
        ])
        w.center()
        w.setFrameAutosaveName("main")
        window = w
        load()
    }

    /// 助手在就开面板（内核停着时面板显示原因和操作）；助手也不在就给出错页
    var wanted: Page { status.helper ? .panel : .error }

    func load() {
        guard web != nil, polled else { return }
        shown = wanted
        switch shown {
        case .panel: web.load(URLRequest(url: PANEL))
        default: web.loadHTMLString(errorPage, baseURL: nil)
        }
    }

    let errorPage = """
        <!doctype html><meta charset="utf-8"><style>
        :root{color-scheme:light dark}
        body{font:15px/1.7 -apple-system,"PingFang SC",sans-serif;max-width:560px;margin:80px auto;padding:0 20px;color:#1c2027}
        @media (prefers-color-scheme: dark){body{color:#e6e8ec;background:#1c1e22}}
        code{font:13px ui-monospace,Menlo,monospace}</style>
        <h2>本地服务没有响应</h2>
        <p>本地助手连不上，可能正在重启，或者没装好。这个窗口会自动重试。</p>
        <p>一直这样的话：重新运行安装包；或在终端运行
        <code>sudo launchctl kickstart -k system/local.neu-v6-free</code>。</p>
        """

    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
        if (e as NSError).code == NSURLErrorCancelled || w !== web { return }
        // 面板打不开（助手正在重启）：先显示出错页，下一轮状态检查再换成该显示的页面
        shown = .error
        w.loadHTMLString(errorPage, baseURL: nil)
    }

    // 本机页面在窗口里开，别的网址（GitHub 等）交给默认浏览器；面板导出的文件走下载
    func webView(
        _ w: WKWebView, decidePolicyFor a: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if a.shouldPerformDownload { return decisionHandler(.download) }
        let url = a.request.url
        let local = url?.absoluteString.hasPrefix(PANEL.absoluteString) == true
        if let url, !local, ["http", "https"].contains(url.scheme ?? "") {
            NSWorkspace.shared.open(url)
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(_ w: WKWebView, navigationAction a: WKNavigationAction, didBecome d: WKDownload) { d.delegate = self }

    func webView(_ w: WKWebView, navigationResponse r: WKNavigationResponse, didBecome d: WKDownload) { d.delegate = self }

    func download(
        _ d: WKDownload, decideDestinationUsing r: URLResponse, suggestedFilename name: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let p = NSSavePanel()
        p.nameFieldStringValue = name
        p.beginSheetModal(for: window!) { completionHandler($0 == .OK ? p.url : nil) }
    }

    func webView(
        _ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction,
        windowFeatures f: WKWindowFeatures
    ) -> WKWebView? {
        if let url = a.request.url { NSWorkspace.shared.open(url) }  // target="_blank"
        return nil
    }

    // 面板用到的 alert / confirm / prompt：WKWebView 默认什么都不显示，要自己弹
    func webView(
        _ w: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let a = NSAlert()
        a.messageText = m
        a.beginSheetModal(for: window!) { _ in completionHandler() }
    }

    func webView(
        _ w: WKWebView, runJavaScriptConfirmPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let a = NSAlert()
        a.messageText = m
        a.addButton(withTitle: "确定")
        a.addButton(withTitle: "取消")
        a.beginSheetModal(for: window!) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(
        _ w: WKWebView, runJavaScriptTextInputPanelWithPrompt p: String, defaultText d: String?,
        initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (String?) -> Void
    ) {
        let a = NSAlert()
        a.messageText = p
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = d ?? ""
        a.accessoryView = field
        a.addButton(withTitle: "确定")
        a.addButton(withTitle: "取消")
        a.beginSheetModal(for: window!) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    // MARK: 菜单栏最上面的程序菜单（没有「编辑」菜单的话，输入框里 ⌘C / ⌘V 不起作用）

    @objc func reloadPage() { load() }
    @objc func zoomIn() { web?.pageZoom = min((web?.pageZoom ?? 1) + 0.1, 2) }
    @objc func zoomOut() { web?.pageZoom = max((web?.pageZoom ?? 1) - 0.1, 0.6) }
    @objc func zoomReset() { web?.pageZoom = 1 }

    func mainMenu() -> NSMenu {
        let bar = NSMenu()
        func sub(_ title: String, _ items: [(String, Selector?, String, AnyObject?)]) {
            let m = NSMenu(title: title)
            for (t, s, k, target) in items {
                if t == "-" { m.addItem(.separator()); continue }
                let i = NSMenuItem(title: t, action: s, keyEquivalent: k)
                i.target = target
                m.addItem(i)
            }
            let top = NSMenuItem()
            top.submenu = m
            bar.addItem(top)
        }
        sub("校园网 v6 免流", [
            ("关于 校园网 v6 免流", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), "", nil),
            ("-", nil, "", nil),
            ("隐藏", #selector(NSApplication.hide(_:)), "h", nil),
            ("退出并恢复普通网络", #selector(quit), "q", self),
        ])
        sub("编辑", [
            ("撤销", Selector(("undo:")), "z", nil), ("重做", Selector(("redo:")), "Z", nil), ("-", nil, "", nil),
            ("剪切", #selector(NSText.cut(_:)), "x", nil), ("拷贝", #selector(NSText.copy(_:)), "c", nil),
            ("粘贴", #selector(NSText.paste(_:)), "v", nil), ("全选", #selector(NSText.selectAll(_:)), "a", nil),
        ])
        sub("显示", [
            ("重新载入", #selector(reloadPage), "r", self), ("-", nil, "", nil),
            ("放大", #selector(zoomIn), "+", self), ("缩小", #selector(zoomOut), "-", self),
            ("实际大小", #selector(zoomReset), "0", self),
        ])
        sub("窗口", [
            ("最小化", #selector(NSWindow.performMiniaturize(_:)), "m", nil),
            ("关闭", #selector(NSWindow.performClose(_:)), "w", nil),
        ])
        return bar
    }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.run()
