import SwiftUI
import AppKit
import Security

extension Notification.Name {
    /// Posted by AppDelegate whenever the window enters or leaves full
    /// screen; the title bar collapses its traffic-light reserve.
    static let rallyFullScreenChanged = Notification.Name("RallyFullScreenChanged")
    static let rallyToggleSidebar = Notification.Name("RallyToggleSidebar")
    static let rallyToggleRightPanel = Notification.Name("RallyToggleRightPanel")
    static let rallyOpenSearch = Notification.Name("RallyOpenSearch")
}

@main
struct RallyApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var sidecar = SidecarManager()

    init() {
        // Smoke mode runs before any GUI exists: CI runners have no window
        // server session for the app, and the Keychain may block on a prompt.
        if ProcessInfo.processInfo.environment["RALLY_SMOKE"] == "1" {
            Smoke.runHeadlessAndExit()
        }
    }

    var body: some Scene {
        WindowGroup("Rally") {
            ContentView()
                .environmentObject(sidecar)
                .frame(minWidth: WindowMetrics.minWidth,
                       minHeight: WindowMetrics.minHeight)
                .task {
                    appDelegate.sidecar = sidecar
                    sidecar.start()
                }
        }
        .defaultSize(width: WindowMetrics.defaultWidth,
                     height: WindowMetrics.defaultHeight)
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("新建对话") {
                    Task { await sidecar.newConversation() }
                }
                .keyboardShortcut("n", modifiers: .command)
            }
            CommandMenu("对话") {
                Button("整理上下文") {
                    appDelegate.confirmCompact(sidecar)
                }
                .keyboardShortcut("k", modifiers: [.command, .shift])
            }
            CommandMenu("视图") {
                Button("折叠/展开左侧栏") {
                    NotificationCenter.default.post(name: .rallyToggleSidebar, object: nil)
                }
                .keyboardShortcut("b", modifiers: .command)
                Button("打开/收起右侧栏") {
                    NotificationCenter.default.post(name: .rallyToggleRightPanel, object: nil)
                }
                .keyboardShortcut("b", modifiers: [.command, .option])
                Button("搜索对话") {
                    NotificationCenter.default.post(name: .rallyOpenSearch, object: nil)
                }
                .keyboardShortcut("k", modifiers: .command)
            }
            CommandGroup(replacing: .help) {
                Button("Rally 帮助") {
                    appDelegate.showHelp()
                }
            }
        }

        Settings {
            SettingsWindowView()
                .environmentObject(sidecar)
        }

        MenuBarExtra("Rally", systemImage: sidecar.isRunning && sidecar.eventsHealthy ? "bolt.fill" : "bolt.slash") {
            Text(!sidecar.isRunning ? "Rally 未运行"
                 : sidecar.eventsHealthy ? "Rally 正在运行"
                 : "Rally 事件连接中断，重连中")
            Divider()
            Button("重新启动服务") {
                sidecar.retry()
            }
            Button("退出 Rally") {
                sidecar.stop()
                NSApp.terminate(nil)
            }
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var sidecar: SidecarManager?
    private var observers: [NSObjectProtocol] = []
    private var lastFullScreen: Bool?

    func applicationWillFinishLaunching(_ notification: Notification) {
        // A second instance must not start a second sidecar: both open the
        // same state directory, the newcomer fails with
        // STATE_DIRECTORY_LOCKED ("database is locked"), and after five
        // restarts the window stays on 未连接 with no models or sessions.
        // Hand over to the instance that already owns it instead.
        let selfPID = ProcessInfo.processInfo.processIdentifier
        var runningShells: [NSRunningApplication] = []
        if let bundleID = Bundle.main.bundleIdentifier {
            runningShells += NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
        }
        // The Electron shell has a different bundle id but shares
        // ~/.rally/state. Detect it too instead of letting the Swift shell
        // fail with a state-lock error the user cannot act on.
        runningShells += NSRunningApplication.runningApplications(
            withBundleIdentifier: "dev.rally.app")
        let other = runningShells.first {
            $0.processIdentifier != selfPID && !$0.isTerminated && $0.isFinishedLaunching
        }
        guard let other else { return }
        other.activate(options: [.activateAllWindows])
        let alert = NSAlert()
        alert.messageText = "Rally 已经在运行"
        alert.informativeText = "为避免两个壳同时占用同一个状态目录，本次启动已退出。"
        alert.addButton(withTitle: "好")
        alert.runModal()
        exit(0)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Keep the traffic lights coaxial with the SwiftUI top bar for the
        // window's whole life: resize, fullscreen, key/main and appearance
        // changes all re-sync from DesignTokens.barHeight (single source).
        let names: [NSNotification.Name] = [
            NSWindow.willEnterFullScreenNotification,
            NSWindow.willExitFullScreenNotification,
            NSWindow.didBecomeKeyNotification,
            NSWindow.didBecomeMainNotification,
            NSWindow.didResignKeyNotification,
            NSWindow.didResizeNotification,
            NSWindow.didEnterFullScreenNotification,
            NSWindow.didExitFullScreenNotification,
            NSWindow.didUpdateNotification,
            NSApplication.didBecomeActiveNotification,
            NSApplication.didChangeScreenParametersNotification,
        ]
        for name in names {
            let observer = NotificationCenter.default.addObserver(
                forName: name, object: nil, queue: .main
            ) { [weak self] note in
                // Neither Notification nor NSWindow is Sendable, and reading
                // an NSWindow property here would break main-actor isolation.
                // Only the object's identity (a pointer) crosses; the window
                // is looked up again on the main actor.
                let identity = note.object.map { ObjectIdentifier($0 as AnyObject) }
                Task { @MainActor in
                    if let identity,
                       let window = NSApp.windows.first(where: { ObjectIdentifier($0) == identity }) {
                        self?.syncTrafficLights(window)
                    } else {
                        self?.syncAllWindows()
                    }
                }
            }
            observers.append(observer)
        }
        // System appearance changes are delivered on the distributed
        // center, not the app's own notification center.
        let appearance = DistributedNotificationCenter.default.addObserver(
            forName: Notification.Name("AppleInterfaceThemeChangedNotification"),
            object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.syncAllWindows() }
        }
        observers.append(appearance)
        syncAllWindows()
    }

    func showHelp() {
        let alert = NSAlert()
        alert.messageText = "Rally 快捷键"
        alert.informativeText = """
        ⌘N  新建对话
        ⇧⌘K 整理上下文
        ⌘K  搜索对话
        ⌘B  折叠/展开左侧栏
        ⌥⌘B 打开/收起右侧栏
        ⌘,  设置
        """
        alert.addButton(withTitle: "好")
        alert.runModal()
    }

    func confirmCompact(_ sidecar: SidecarManager) {
        let alert = NSAlert()
        alert.messageText = "整理上下文？"
        alert.informativeText = "运行时会压缩当前对话的上下文，已经写出的消息不会删除，但它不可撤销。"
        alert.addButton(withTitle: "整理")
        alert.addButton(withTitle: "取消")
        alert.alertStyle = .warning
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        Task { await sidecar.compactChat() }
    }

    private func syncAllWindows() {
        for window in NSApp.windows { syncTrafficLights(window) }
    }

    /// Make the titlebar container exactly barHeight tall, anchored to the
    /// window top, and center the three standard window buttons on
    /// barCenterY. Resizing the container (not just moving buttons) stops
    /// AppKit layout from resetting the buttons to the default ~28pt
    /// titlebar geometry on the next pass. No hard-coded y: everything
    /// derives from DesignTokens.barHeight. didUpdate re-syncs after any
    /// system relayout; the equality guards keep it from looping.
    private func syncTrafficLights(_ window: NSWindow) {
        guard window.styleMask.contains(.titled) else { return }
        let fullScreen = window.styleMask.contains(.fullScreen)
        // Only the main WindowGroup drives the title bar's full-screen
        // reserve; the Settings window must not flip it.
        if window.title.hasPrefix("Rally"), lastFullScreen != fullScreen {
            lastFullScreen = fullScreen
            NotificationCenter.default.post(name: .rallyFullScreenChanged,
                                            object: fullScreen)
        }
        // In full screen the traffic lights are hidden; resizing their
        // container would fight AppKit's own full-screen layout.
        if fullScreen { return }
        if !window.isMovableByWindowBackground {
            // The hidden title bar removes the only drag handle; blank
            // title-bar space must still move the window.
            window.isMovableByWindowBackground = true
        }
        if !window.titlebarAppearsTransparent {
            window.titlebarAppearsTransparent = true
        }
        if window.titleVisibility != .hidden {
            window.titleVisibility = .hidden
        }
        if !window.styleMask.contains(.fullSizeContentView) {
            window.styleMask.insert(.fullSizeContentView)
        }
        guard let close = window.standardWindowButton(.closeButton),
              let titlebar = close.superview else { return }
        // titlebar is NSTitlebarView inside NSTitlebarContainerView; resize
        // the container so its height is the bar height.
        if let container = titlebar.superview {
            var frame = container.frame
            let targetY = window.frame.height - DesignTokens.barHeight
            if abs(frame.height - DesignTokens.barHeight) > 0.5
                || abs(frame.origin.y - targetY) > 0.5 {
                frame.origin.y = targetY
                frame.size.height = DesignTokens.barHeight
                container.frame = frame
            }
        }
        if abs(titlebar.frame.height - DesignTokens.barHeight) > 0.5 {
            var frame = titlebar.frame
            frame.origin.y = 0
            frame.size.height = DesignTokens.barHeight
            titlebar.frame = frame
        }
        for type in [NSWindow.ButtonType.closeButton,
                     .miniaturizeButton, .zoomButton] {
            guard let button = window.standardWindowButton(type),
                  let superview = button.superview else { continue }
            var frame = button.frame
            if superview.isFlipped {
                frame.origin.y = DesignTokens.barCenterY - frame.height / 2
            } else {
                frame.origin.y = superview.bounds.height
                    - DesignTokens.barCenterY - frame.height / 2
            }
            if abs(button.frame.origin.y - frame.origin.y) > 0.5 {
                button.frame = frame
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        sidecar?.stop()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }
}

/// CI smoke mode: spawn the bundled sidecar with an ephemeral vault key (no
/// Keychain), wait for the handshake, call app:info over RPC, print a marker
/// line, and exit. Synchronous on purpose; it runs before the GUI starts.
enum Smoke {
    static func runHeadlessAndExit() -> Never {
        do {
            let version = try run()
            print("RALLY_SMOKE_OK \(version)")
            exit(0)
        } catch {
            print("RALLY_SMOKE_FAILED \(error.localizedDescription)")
            exit(1)
        }
    }

    private static func run() throws -> String {
        let env = ProcessInfo.processInfo.environment
        let node: URL
        let entry: URL
        if let nodePath = env["RALLY_SIDECAR_NODE"], let entryPath = env["RALLY_SIDECAR_ENTRY"] {
            node = URL(fileURLWithPath: nodePath)
            entry = URL(fileURLWithPath: entryPath)
        } else {
            guard let resources = Bundle.main.resourceURL else {
                throw failure("找不到应用资源目录")
            }
            node = resources.appendingPathComponent("sidecar/node")
            entry = resources.appendingPathComponent("sidecar/server/src/main/sidecar.ts")
        }

        let token = try randomBase64URL(32)
        let vaultKey = try randomBase64URL(32)

        let process = Process()
        process.executableURL = node
        process.arguments = [entry.path]
        var environment = env
        if let resources = Bundle.main.resourceURL {
            let sidecar = resources.appendingPathComponent("sidecar")
            environment["RALLY_BUILTIN_SKILLS_DIR"] = sidecar.appendingPathComponent("skills").path
            environment["RALLY_EXTERNAL_AGENTS_DIR"] = sidecar.appendingPathComponent("server/external-agents").path
        }
        process.environment = environment
        let stdin = Pipe()
        let stdout = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.standardError
        try process.run()
        defer {
            try? stdin.fileHandleForWriting.close()
            if process.isRunning { process.terminate() }
        }

        let config: JSONValue = .object(["token": .string(token), "vaultKey": .string(vaultKey)])
        var line = try JSONEncoder().encode(config)
        line.append(UInt8(ascii: "\n"))
        try stdin.fileHandleForWriting.write(contentsOf: line)

        let handshake = try readHandshake(from: stdout.fileHandleForReading, process: process)
        guard case .number(let port)? = handshake["port"] else {
            throw failure("握手缺少端口")
        }

        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(Int(port))/v1/rpc")!)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(
            JSONValue.object(["channel": .string("app:info"), "args": .array([])])
        )
        let semaphore = DispatchSemaphore(value: 0)
        let result = ResultBox(.failure(failure("RPC 无响应")))
        URLSession.shared.dataTask(with: request) { data, response, error in
            defer { semaphore.signal() }
            if let error {
                result.set(.failure(error))
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200, let data,
                  let value = try? JSONDecoder().decode(JSONValue.self, from: data)
            else {
                result.set(.failure(failure("RPC 状态 \(status)")))
                return
            }
            result.set(.success(value))
        }.resume()
        guard semaphore.wait(timeout: .now() + 30) == .success else {
            throw failure("RPC 超时")
        }
        let info = try result.value.get()
        return info["version"]?.stringValue ?? "?"
    }

    /// The completion handler runs off the calling thread, so the result cannot
    /// live in a captured local variable under Swift 6 strict concurrency. The
    /// semaphore already orders the write before the read; the lock makes that
    /// ordering explicit to the compiler.
    private final class ResultBox: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: Result<JSONValue, Error>

        init(_ initial: Result<JSONValue, Error>) {
            stored = initial
        }

        func set(_ newValue: Result<JSONValue, Error>) {
            lock.lock()
            defer { lock.unlock() }
            stored = newValue
        }

        var value: Result<JSONValue, Error> {
            lock.lock()
            defer { lock.unlock() }
            return stored
        }
    }

    private static func readHandshake(from handle: FileHandle, process: Process) throws -> JSONValue {
        let semaphore = DispatchSemaphore(value: 0)
        let box = HandshakeBox()
        handle.readabilityHandler = { fileHandle in
            let data = fileHandle.availableData
            if data.isEmpty || box.append(data) {
                semaphore.signal()
            }
        }
        defer { handle.readabilityHandler = nil }
        guard semaphore.wait(timeout: .now() + 90) == .success, let handshake = box.handshake else {
            throw failure(process.isRunning ? "握手超时" : "sidecar 启动失败（status \(process.terminationStatus)）")
        }
        return handshake
    }

    /// The readability handler runs on its own queue, so the bytes it reads
    /// cannot live in captured local variables: that is a data race the
    /// compiler rejects under Swift 6 strict concurrency (the old code only
    /// compiled because Package.swift pins the Swift 5 language mode). One
    /// lock covers both the buffer and the decoded value, and the semaphore
    /// still hands the result back to the waiting caller.
    private final class HandshakeBox: @unchecked Sendable {
        private let lock = NSLock()
        private var buffer = Data()
        private var decoded: JSONValue?

        /// Appends a chunk and decodes once a newline completes the line.
        /// Returns true when a full line was consumed, so the caller signals.
        func append(_ chunk: Data) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            buffer.append(chunk)
            guard let newline = buffer.firstIndex(of: UInt8(ascii: "\n")) else { return false }
            let lineData = buffer.subdata(in: buffer.startIndex..<newline)
            decoded = try? JSONDecoder().decode(JSONValue.self, from: lineData)
            return true
        }

        var handshake: JSONValue? {
            lock.lock()
            defer { lock.unlock() }
            return decoded
        }
    }

    private static func randomBase64URL(_ count: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else {
            throw failure("随机数生成失败")
        }
        return Data(bytes).base64URLEncoded
    }

    private static func failure(_ message: String) -> NSError {
        NSError(domain: "RallyMac.Smoke", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
