import SwiftUI

/// M0 status window: proves the sidecar handshake, RPC, and event stream.
/// The real conversation UI lands in M1.
struct ContentView: View {
    @EnvironmentObject private var sidecar: SidecarManager

    var body: some View {
        NavigationSplitView {
            List {
                Section("服务") {
                    LabeledContent("状态", value: phaseText)
                    if let info = sidecar.appInfo {
                        LabeledContent("版本", value: info["version"]?.stringValue ?? "-")
                        LabeledContent("Node", value: info["versions"]?["node"]?.stringValue ?? "-")
                    }
                    if let identity = sidecar.identityState {
                        LabeledContent("身份", value: identity["name"]?.stringValue ?? "-")
                    }
                }
                Section("操作") {
                    Button("刷新状态") { Task { await sidecar.refresh() } }
                        .disabled(!sidecar.isRunning)
                    Button("重新启动服务") {
                        sidecar.stop()
                        sidecar.start()
                    }
                }
                if let error = sidecar.lastError {
                    Section("错误") {
                        Text(error).foregroundStyle(.red)
                    }
                }
            }
            .navigationSplitViewColumnWidth(min: 220, ideal: 260)
        } detail: {
            VStack(alignment: .leading, spacing: 12) {
                Text("工作区状态").font(.headline)
                ScrollView {
                    Text(sidecar.workspaceState?.prettyPrinted ?? "等待 sidecar 就绪…")
                        .font(.system(.caption, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                Divider()
                Text("事件流").font(.headline)
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(sidecar.recentEvents.enumerated()), id: \.offset) { _, line in
                            Text(line)
                                .font(.system(.caption, design: .monospaced))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .frame(height: 160)
            }
            .padding()
        }
    }

    private var phaseText: String {
        switch sidecar.phase {
        case .stopped: return "已停止"
        case .starting: return "启动中…"
        case .running(let port, let pid): return "运行中（端口 \(port)，pid \(pid)）"
        case .restarting(let attempt): return "重启中（第 \(attempt) 次）"
        case .failed(let message): return "启动失败：\(message)"
        }
    }
}
