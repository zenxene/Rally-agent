import SwiftUI
import AppKit
import Security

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
                .frame(minWidth: 980, minHeight: 600)
                .task {
                    appDelegate.sidecar = sidecar
                    sidecar.start()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentMinSize)

        MenuBarExtra("Rally", systemImage: sidecar.isRunning ? "bolt.fill" : "bolt.slash") {
            Text(sidecar.isRunning ? "Rally 正在运行" : "Rally 未运行")
            Divider()
            Button("重新启动服务") {
                sidecar.stop()
                sidecar.start()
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

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Keep the traffic lights coaxial with the SwiftUI top bar for the
        // window's whole life: resize, fullscreen, key/main and appearance
        // changes all re-sync from DesignTokens.barHeight (single source).
        let names: [NSNotification.Name] = [
            NSWindow.didBecomeKeyNotification,
            NSWindow.didBecomeMainNotification,
            NSWindow.didResizeNotification,
            NSWindow.didEnterFullScreenNotification,
            NSWindow.didExitFullScreenNotification,
            NSWindow.didUpdateNotification,
            NSApplication.didBecomeActiveNotification,
        ]
        for name in names {
            let observer = NotificationCenter.default.addObserver(
                forName: name, object: nil, queue: .main
            ) { [weak self] note in
                Task { @MainActor in
                    if let window = note.object as? NSWindow {
                        self?.syncTrafficLights(window)
                    } else {
                        self?.syncAllWindows()
                    }
                }
            }
            observers.append(observer)
        }
        syncAllWindows()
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
        var result: Result<JSONValue, Error> = .failure(failure("RPC 无响应"))
        URLSession.shared.dataTask(with: request) { data, response, error in
            defer { semaphore.signal() }
            if let error {
                result = .failure(error)
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200, let data,
                  let value = try? JSONDecoder().decode(JSONValue.self, from: data)
            else {
                result = .failure(failure("RPC 状态 \(status)"))
                return
            }
            result = .success(value)
        }.resume()
        guard semaphore.wait(timeout: .now() + 30) == .success else {
            throw failure("RPC 超时")
        }
        let info = try result.get()
        return info["version"]?.stringValue ?? "?"
    }

    private static func readHandshake(from handle: FileHandle, process: Process) throws -> JSONValue {
        let semaphore = DispatchSemaphore(value: 0)
        var buffer = Data()
        var handshake: JSONValue?
        handle.readabilityHandler = { fileHandle in
            let data = fileHandle.availableData
            if data.isEmpty {
                semaphore.signal()
                return
            }
            buffer.append(data)
            if let newline = buffer.firstIndex(of: UInt8(ascii: "\n")) {
                let lineData = buffer.subdata(in: buffer.startIndex..<newline)
                handshake = try? JSONDecoder().decode(JSONValue.self, from: lineData)
                semaphore.signal()
            }
        }
        defer { handle.readabilityHandler = nil }
        guard semaphore.wait(timeout: .now() + 90) == .success, let handshake else {
            throw failure(process.isRunning ? "握手超时" : "sidecar 启动失败（status \(process.terminationStatus)）")
        }
        return handshake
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
