import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate {
    private var mainWindow: NSWindow?
    private var webView: WKWebView?
    private var popupWindows: [NSWindow] = []
    private var serverProcess: Process?
    private var serverUrl: URL?
    private var launched = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMainMenu()
        createMainWindow()
        startLocalServer()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopLocalServer()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private func buildMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Kitchen Dashboard", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Hide Kitchen Dashboard", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Kitchen Dashboard", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Reload", action: #selector(reloadPage), keyEquivalent: "r")
        viewMenu.addItem(withTitle: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        viewMenuItem.submenu = viewMenu

        let winMenuItem = NSMenuItem()
        mainMenu.addItem(winMenuItem)
        let winMenu = NSMenu(title: "Window")
        winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winMenuItem.submenu = winMenu

        NSApp.mainMenu = mainMenu
    }

    private func createMainWindow() {
        let config = WKWebViewConfiguration()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        let wv = WKWebView(frame: .zero, configuration: config)
        wv.uiDelegate = self
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")
        self.webView = wv

        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Kitchen Dashboard"
        win.backgroundColor = NSColor(srgbRed: 0.08, green: 0.07, blue: 0.11, alpha: 1.0)
        win.minSize = NSSize(width: 900, height: 640)
        win.contentView = wv
        win.center()
        win.makeKeyAndOrderFront(nil)
        win.delegate = self
        self.mainWindow = win

        wv.loadHTMLString("""
        <!DOCTYPE html>
        <html><body style="margin:0;background:#14111a;color:#f4f0e8;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;">
          <div style="text-align:center;">
            <div style="font-size:20px;font-weight:700;letter-spacing:0.06em;margin-bottom:8px;">KITCHEN DASHBOARD</div>
            <div style="font-size:14px;color:#b8adc9;">Starting local engine...</div>
          </div>
        </body></html>
        """, baseURL: nil)
    }

    private func findNodeBinary() -> String? {
        let candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        let fm = FileManager.default
        for c in candidates {
            if fm.isExecutableFile(atPath: c) { return c }
        }
        return nil
    }

    private func startLocalServer() {
        guard let nodeBin = findNodeBinary() else {
            showError("Node.js not found", "Install Node.js (v20+) from https://nodejs.org so Kitchen Dashboard can run its local engine.")
            return
        }
        guard let resourceUrl = Bundle.main.resourceURL else {
            showError("App bundle error", "Missing Resources directory inside Kitchen Dashboard.app.")
            return
        }
        let appDir = resourceUrl.appendingPathComponent("app")
        let serverScript = appDir.appendingPathComponent("src/main/server.mjs").path
        guard FileManager.default.fileExists(atPath: serverScript) else {
            showError("Missing server", "Could not find \(serverScript).")
            return
        }

        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Kitchen Dashboard")
        try? FileManager.default.createDirectory(at: appSupport, withIntermediateDirectories: true)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [serverScript]
        proc.currentDirectoryURL = appDir

        var env = ProcessInfo.processInfo.environment
        env["PORT"] = "0"
        env["KITCHEN_DATA_DIR"] = appSupport.path
        let extraPath = "/opt/homebrew/bin:/usr/local/bin"
        env["PATH"] = extraPath + ":" + (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
        proc.environment = env

        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe

        var buffer = ""
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { return }
            guard let chunk = String(data: data, encoding: .utf8) else { return }
            buffer += chunk
            if let self = self, !self.launched, let range = buffer.range(of: "http://127.0.0.1:[0-9]+/", options: .regularExpression) {
                let urlStr = String(buffer[range])
                if let url = URL(string: urlStr) {
                    self.launched = true
                    self.serverUrl = url
                    DispatchQueue.main.async {
                        self.webView?.load(URLRequest(url: url))
                    }
                }
            }
        }

        proc.terminationHandler = { [weak self] p in
            pipe.fileHandleForReading.readabilityHandler = nil
            DispatchQueue.main.async {
                if let self = self, !self.launched, p.terminationStatus != 0 {
                    self.showError("Server failed to start", buffer.isEmpty ? "Exit code \(p.terminationStatus)" : String(buffer.suffix(500)))
                }
            }
        }

        do {
            try proc.run()
            self.serverProcess = proc
        } catch {
            showError("Could not launch local server", error.localizedDescription)
        }
    }

    private func stopLocalServer() {
        guard let proc = serverProcess else { return }
        if proc.isRunning {
            proc.terminate()
            proc.waitUntilExit()
        }
        serverProcess = nil
    }

    @objc private func reloadPage() {
        webView?.reload()
    }

    private func showError(_ title: String, _ message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.alertStyle = .warning
        alert.runModal()
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let targetUrl = navigationAction.request.url else { return nil }
        let popWv = WKWebView(frame: .zero, configuration: configuration)
        popWv.uiDelegate = self
        popWv.navigationDelegate = self
        let popWin = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1120, height: 720),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        popWin.title = "Kitchen Dashboard — Seating"
        popWin.contentView = popWv
        popWin.center()
        popWin.makeKeyAndOrderFront(nil)
        popWin.delegate = self
        popupWindows.append(popWin)
        popWv.load(URLRequest(url: targetUrl))
        return popWv
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.allow); return }
        if let scheme = url.scheme?.lowercased(), (scheme == "http" || scheme == "https"),
           let host = url.host?.lowercased(), host != "127.0.0.1" && host != "localhost" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func windowWillClose(_ notification: Notification) {
        guard let closing = notification.object as? NSWindow else { return }
        popupWindows.removeAll { $0 === closing }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.activate(ignoringOtherApps: true)
app.run()
