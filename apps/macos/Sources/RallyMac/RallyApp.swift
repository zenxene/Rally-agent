import SwiftUI
import AppKit

@main
struct RallyApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var sidecar = SidecarManager()

    var body: some Scene {
        WindowGroup("Rally") {
            ContentView()
                .environmentObject(sidecar)
                .frame(minWidth: 720, minHeight: 520)
                .task {
                    appDelegate.sidecar = sidecar
                    sidecar.start()
                    await Smoke.runIfRequested(sidecar: sidecar)
                }
        }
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

    func applicationWillTerminate(_ notification: Notification) {
        sidecar?.stop()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }
}

/// CI smoke mode: RALLY_SMOKE=1 starts the sidecar, waits for the handshake,
/// calls app:info, prints a marker line, and exits 0. Any failure exits 1.
enum Smoke {
    @MainActor
    static func runIfRequested(sidecar: SidecarManager) async {
        guard ProcessInfo.processInfo.environment["RALLY_SMOKE"] == "1" else { return }
        for _ in 0..<120 {
            if sidecar.isRunning, let info = sidecar.appInfo {
                print("RALLY_SMOKE_OK \(info["version"]?.stringValue ?? "?")")
                sidecar.stop()
                exit(0)
            }
            if case .failed(let message) = sidecar.phase {
                print("RALLY_SMOKE_FAILED \(message)")
                exit(1)
            }
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        print("RALLY_SMOKE_FAILED timeout")
        exit(1)
    }
}
