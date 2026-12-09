import SwiftUI

/// Simple text terminal over the sidecar terminal channels
/// (terminal:create/write/resize/ack/close + terminal:event).
///
/// This is deliberately NOT a VT/xterm emulator: output is ANSI-stripped
/// plain text in a scrolling view, input is line-based (Enter sends the
/// line plus "\n"). Full-screen programs (vim, top, pagers) will not
/// render usefully; ordinary shell commands will. A real emulator
/// (SwiftTerm) can replace the rendering later without changing the
/// channel contract.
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
    @State private var input = ""

    init(sidecar: SidecarManager, id: String = "term-\(UUID().uuidString.prefix(8))", taskId: String? = nil) {
        self.sidecar = sidecar
        _model = StateObject(wrappedValue: TerminalViewModel(id: id, taskId: taskId))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider().overlay(theme.outlineVariant.opacity(0.5))
            output
            Divider().overlay(theme.outlineVariant.opacity(0.5))
            inputRow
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

    private var output: some View {
        GeometryReader { proxy in
            ScrollViewReader { scroll in
                ScrollView {
                    Text(model.output.isEmpty ? " " : model.output)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(theme.onSurface)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .id("terminal-bottom")
                }
                .onChange(of: model.output) { _, _ in
                    scroll.scrollTo("terminal-bottom", anchor: .bottom)
                }
            }
            .onAppear { model.viewSizeChanged(proxy.size, sidecar: sidecar) }
            .onChange(of: proxy.size) { _, size in
                model.viewSizeChanged(size, sidecar: sidecar)
            }
        }
    }

    private var inputRow: some View {
        HStack(spacing: 8) {
            Text("›")
                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                .foregroundStyle(theme.primary)
            TextField("输入命令，回车发送", text: $input)
                .textFieldStyle(.plain)
                .font(.system(size: 12.5, design: .monospaced))
                .foregroundStyle(theme.onSurface)
                .disabled(model.state?.status != "running")
                .onSubmit {
                    let line = input
                    input = ""
                    Task { await model.send(line: line, sidecar: sidecar) }
                }
        }
        .padding(.horizontal, 12)
        .frame(height: 38)
        .background(theme.surfaceContainerLow)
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
    @Published private(set) var output = ""
    @Published private(set) var error: String?
    @Published private(set) var closed = false

    private var subscription: UUID?
    private var started = false
    private var cols = 100
    private var rows = 30
    /// Bytes received since the last terminal:ack. The PTY host pauses
    /// output at 128 KB unacknowledged, so ack well before that.
    private var unackedBytes = 0
    /// Tail of a chunk that may be an incomplete escape sequence split
    /// across chunks; prepended to the next chunk before stripping.
    private var pendingEscape = ""

    private static let maxOutputChars = 200_000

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
            let value = try await sidecar.rpc("terminal:create", args)
            state = value.decoded(TerminalSessionState.self)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    func send(line: String, sidecar: SidecarManager) async {
        do {
            _ = try await sidecar.rpc("terminal:write", [.string(id), .string(line + "\n")])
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

    /// Approximate character grid from the view size (12pt monospaced
    /// advance ≈ 7.23pt, line height ≈ 15pt) and push terminal:resize
    /// when the grid actually changes.
    func viewSizeChanged(_ size: CGSize, sidecar: SidecarManager) {
        let newCols = max(20, min(500, Int((size.width - 24) / 7.23)))
        let newRows = max(5, min(300, Int((size.height - 24) / 15)))
        guard newCols != cols || newRows != rows else { return }
        cols = newCols
        rows = newRows
        guard started, state?.status == "running" else { return }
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
            append(chunk)
            unackedBytes += chunk.utf8.count
            if unackedBytes >= 16384, case .number(let seq)? = event["seq"] {
                unackedBytes = 0
                Task { _ = try? await sidecar.rpc("terminal:ack", [.string(id), .number(seq)]) }
            }
        default:
            break
        }
    }

    private func append(_ chunk: String) {
        var text = pendingEscape + chunk
        pendingEscape = ""
        // Hold back a trailing partial escape sequence (ESC alone, or
        // ESC [ / ESC ] with no terminator yet) for the next chunk.
        if let escIndex = text.lastIndex(of: "\u{1B}") {
            let tail = text[escIndex...]
            if tail.count <= 32, !Self.isCompleteEscape(String(tail)) {
                pendingEscape = String(tail)
                text = String(text[..<escIndex])
            }
        }
        output += Self.stripANSI(text)
        if output.count > Self.maxOutputChars {
            output.removeFirst(output.count - Self.maxOutputChars)
        }
    }

    private static func isCompleteEscape(_ tail: String) -> Bool {
        // CSI ends with a byte in @...~; OSC ends with BEL or ESC \.
        if tail.hasPrefix("\u{1B}[") {
            return tail.dropFirst(2).contains { (Character("@")...Character("~")).contains($0) }
        }
        if tail.hasPrefix("\u{1B}]") {
            return tail.contains("\u{07}") || tail.contains("\u{1B}\\")
        }
        return tail.count > 2
    }

    /// Strip ANSI/VT escape sequences and normalize line endings.
    /// Handles CSI (colors, cursor moves), OSC (titles, hyperlinks),
    /// two-byte escapes, CR/LF, and backspace-as-erase-previous-char.
    /// Cursor-addressed redraws collapse into appended lines — the
    /// known cost of not being a VT emulator.
    static func stripANSI(_ text: String) -> String {
        var result = ""
        result.reserveCapacity(text.count)
        var index = text.startIndex
        while index < text.endIndex {
            let char = text[index]
            switch char {
            case "\u{1B}":
                let next = text.index(after: index)
                guard next < text.endIndex else { return result }
                switch text[next] {
                case "[":  // CSI: parameter/intermediate bytes, then final @...~
                    var cursor = text.index(after: next)
                    while cursor < text.endIndex, !(Character("@")...Character("~")).contains(text[cursor]) {
                        cursor = text.index(after: cursor)
                    }
                    index = cursor < text.endIndex ? text.index(after: cursor) : cursor
                case "]":  // OSC: until BEL or ESC \
                    var cursor = text.index(after: next)
                    while cursor < text.endIndex {
                        if text[cursor] == "\u{07}" {
                            cursor = text.index(after: cursor)
                            break
                        }
                        if text[cursor] == "\u{1B}" {
                            let after = text.index(after: cursor)
                            if after < text.endIndex, text[after] == "\\" {
                                cursor = text.index(after: after)
                                break
                            }
                        }
                        cursor = text.index(after: cursor)
                    }
                    index = cursor
                default:  // two-byte escape (charset selects are three bytes)
                    var cursor = text.index(after: next)
                    if "()*+#%".contains(text[next]), cursor < text.endIndex {
                        cursor = text.index(after: cursor)
                    }
                    index = cursor
                }
            case "\r":
                let next = text.index(after: index)
                if next < text.endIndex, text[next] == "\n" {
                    result.append("\n")
                    index = text.index(after: next)
                } else {
                    result.append("\n")
                    index = next
                }
            case "\u{08}":  // backspace
                if !result.isEmpty, result.last != "\n" { result.removeLast() }
                index = text.index(after: index)
            case "\u{07}":  // bell
                index = text.index(after: index)
            default:
                result.append(char)
                index = text.index(after: index)
            }
        }
        return result
    }
}
