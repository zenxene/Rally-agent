import SwiftUI

/// Command terminal over the sidecar terminal channels
/// (terminal:create/write/resize/ack/close + terminal:event), rendered
/// by SwiftTerm (see TerminalOutputView): a real VT/xterm emulator, so
/// colours, cursor addressing and full-screen programs (vim, top,
/// pagers) work, and keyboard input — including Ctrl-C, arrows and
/// paste — goes to the PTY as raw bytes instead of line-based entry.
///
/// Usage from the work surface:
///   TerminalView(sidecar: sidecar)                 // workspace cwd
///   TerminalView(sidecar: sidecar, taskId: task.id) // task cwd
/// Give each tab a stable `id` if the view may be recreated; the
/// sidecar returns the existing session for a repeated create. The
/// session is NOT closed on disappear (tabs keep content alive); use
/// the close button, or call model.close() when the tab really closes.
struct TerminalView: View {
    @Environment(\.rallyTheme) private var theme
    @ObservedObject var sidecar: SidecarManager
    @StateObject private var model: TerminalViewModel

    init(sidecar: SidecarManager, id: String = "term-\(UUID().uuidString.prefix(8))", taskId: String? = nil) {
        self.sidecar = sidecar
        _model = StateObject(wrappedValue: TerminalViewModel(id: id, taskId: taskId))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider().overlay(theme.outlineVariant.opacity(0.5))
            TerminalOutputView(
                rawOutput: model.rawOutput,
                theme: theme,
                onSend: { data in
                    Task { await model.send(data: data, sidecar: sidecar) }
                },
                onResize: { cols, rows in
                    model.gridChanged(cols: cols, rows: rows, sidecar: sidecar)
                })
        }
        .background(theme.surfaceContainerLowest)
        .task { await model.start(sidecar: sidecar) }
        // If the tab opened before the sidecar handshake finished, retry
        // creation once it is running.
        .onChange(of: sidecar.phase) { _, phase in
            if case .running = phase {
                Task { await model.start(sidecar: sidecar) }
            }
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
            Text(model.state?.shell ?? "终端")
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(theme.onSurface)
            if let cwd = model.state?.cwd {
                Text(cwd)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.onSurfaceVariant)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer()
            Text(statusText)
                .font(.system(size: 11))
                .foregroundStyle(theme.onSurfaceVariant)
            Button {
                Task { await model.close(sidecar: sidecar) }
            } label: {
                Image(systemName: "xmark.circle")
                    .font(.system(size: 13))
            }
            .buttonStyle(.plain)
            .foregroundStyle(theme.onSurfaceVariant)
            .help("关闭终端会话")
            .disabled(model.state?.status == "exited" || model.closed)
        }
        .padding(.horizontal, 12)
        .frame(height: 36)
    }

    private var statusColor: Color {
        switch model.state?.status {
        case "running": return theme.ok
        case "starting": return theme.warn
        case "error": return theme.error
        default: return theme.outline
        }
    }

    private var statusText: String {
        if model.closed { return "已关闭" }
        switch model.state?.status {
        case "running": return "运行中"
        case "starting": return "启动中"
        case "exited":
            if let code = model.state?.exitCode { return "已退出（\(code)）" }
            return "已退出"
        case "error": return model.state?.error ?? "出错"
        default: return model.error ?? "未启动"
        }
    }
}

@MainActor
final class TerminalViewModel: ObservableObject {
    let id: String
    private let taskId: String?

    @Published private(set) var state: TerminalSessionState?
    /// Raw PTY stream, escape sequences intact, fed to SwiftTerm.
    /// Retained so a recreated emulator view can replay it.
    @Published private(set) var rawOutput = ""
    @Published private(set) var error: String?
    @Published private(set) var closed = false

    private var subscription: UUID?
    private var started = false
    private var cols = 100
    private var rows = 30
    /// Grid last sent to the sidecar (create or resize), so a grid
    /// change that lands before the session is running is not lost.
    private var sentCols = 0
    private var sentRows = 0
    /// Bytes received since the last terminal:ack. The PTY host pauses
    /// output at 128 KB unacknowledged, so ack well before that.
    private var unackedBytes = 0

    /// Replay-buffer cap. SwiftTerm keeps its own scrollback; this only
    /// bounds what a recreated view replays.
    static let maxRawOutputChars = 512_000
    static let retainedRawOutputChars = 384_000

    init(id: String, taskId: String?) {
        self.id = id
        self.taskId = taskId
    }

    func start(sidecar: SidecarManager) async {
        // Allow one retry path: a previous attempt that failed before a
        // session existed (e.g. sidecar not ready yet).
        guard !started || (state == nil && error != nil && !closed) else { return }
        started = true
        if let subscription { sidecar.unsubscribe(subscription) }
        subscription = sidecar.subscribe(channel: "terminal:event") { [weak self] data in
            self?.apply(event: data, sidecar: sidecar)
        }
        do {
            var args: [JSONValue] = [
                .string(id),
                .object(["cols": .number(Double(cols)), "rows": .number(Double(rows))]),
            ]
            if let taskId { args.append(.string(taskId)) }
            sentCols = cols
            sentRows = rows
            let value = try await sidecar.rpc("terminal:create", args)
            state = value.decoded(TerminalSessionState.self)
            error = nil
            syncGrid(sidecar: sidecar)
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Raw keyboard/paste bytes from SwiftTerm, forwarded verbatim.
    func send(data: ArraySlice<UInt8>, sidecar: SidecarManager) async {
        guard state?.status == "running" else { return }
        let text = String(decoding: data, as: UTF8.self)
        guard !text.isEmpty else { return }
        do {
            _ = try await sidecar.rpc("terminal:write", [.string(id), .string(text)])
        } catch {
            self.error = error.localizedDescription
        }
    }

    func close(sidecar: SidecarManager) async {
        if let subscription { sidecar.unsubscribe(subscription) }
        subscription = nil
        _ = try? await sidecar.rpc("terminal:close", [.string(id)])
        closed = true
        if let state {
            self.state = TerminalSessionState(
                id: state.id, cwd: state.cwd, shell: state.shell,
                status: "exited", exitCode: state.exitCode, error: state.error)
        }
    }

    /// SwiftTerm reports the real character grid for its frame; push
    /// terminal:resize only when the grid actually changes.
    func gridChanged(cols newCols: Int, rows newRows: Int, sidecar: SidecarManager) {
        // Ignore degenerate grids from the emulator's initial zero
        // frame instead of resizing the PTY down and back up.
        guard newCols >= 20, newRows >= 5 else { return }
        let clampedCols = min(500, newCols)
        let clampedRows = min(300, newRows)
        guard clampedCols != cols || clampedRows != rows else { return }
        cols = clampedCols
        rows = clampedRows
        syncGrid(sidecar: sidecar)
    }

    private func syncGrid(sidecar: SidecarManager) {
        guard started, state?.status == "running",
              cols != sentCols || rows != sentRows else { return }
        sentCols = cols
        sentRows = rows
        Task {
            _ = try? await sidecar.rpc("terminal:resize", [
                .string(id),
                .object(["cols": .number(Double(cols)), "rows": .number(Double(rows))]),
            ])
        }
    }

    private func apply(event: JSONValue, sidecar: SidecarManager) {
        switch event["type"]?.stringValue {
        case "state":
            guard let next = event["state"]?.decoded(TerminalSessionState.self),
                  next.id == id else { return }
            state = next
        case "data":
            guard event["id"]?.stringValue == id,
                  let chunk = event["data"]?.stringValue else { return }
            rawOutput = Self.trimmedBuffer(rawOutput + chunk)
            unackedBytes += chunk.utf8.count
            if unackedBytes >= 16384, case .number(let seq)? = event["seq"] {
                unackedBytes = 0
                Task { _ = try? await sidecar.rpc("terminal:ack", [.string(id), .number(seq)]) }
            }
        default:
            break
        }
    }

    /// Cap the replay buffer, cutting at a line boundary so the retained
    /// tail does not start mid-escape-sequence when replayed.
    static func trimmedBuffer(_ text: String) -> String {
        guard text.count > maxRawOutputChars else { return text }
        let tail = text.suffix(retainedRawOutputChars)
        if let newline = tail.firstIndex(of: "\n") {
            return String(tail[tail.index(after: newline)...])
        }
        return String(tail)
    }
}
