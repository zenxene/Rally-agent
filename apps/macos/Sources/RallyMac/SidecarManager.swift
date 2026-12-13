import Foundation
import Security

enum SidecarError: LocalizedError {
    case notRunning

    var errorDescription: String? {
        switch self {
        case .notRunning: return "sidecar 尚未就绪"
        }
    }
}

/// Owns the Node sidecar process: launch with a per-launch token, read the
/// stdout handshake, keep the event stream flowing, restart on crash with
/// backoff, and make sure nothing is left running when the app quits.
@MainActor
final class SidecarManager: ObservableObject {
    enum Phase: Equatable {
        case stopped
        case starting
        case running(port: Int, pid: Int32)
        case restarting(attempt: Int)
        case failed(String)
    }

    @Published private(set) var phase: Phase = .stopped
    @Published private(set) var appInfo: JSONValue?
    @Published private(set) var workspaceState: JSONValue?
    @Published private(set) var identityState: JSONValue?
    @Published private(set) var chatState: ChatState?
    @Published private(set) var taskBoard: TaskBoard?
    /// History conversations from the sidecar-only `sessions:list` channel
    /// (read-only derivation of chat_reset boundaries + retained history).
    /// Empty until the first successful refresh; switching to a past
    /// conversation is not supported by the runtime (see refreshSessions).
    @Published private(set) var sessions: [SessionSummary] = []
    /// `models:state` subset the picker needs: available models plus the
    /// active selection. Provider secrets stay in the runtime.
    @Published private(set) var modelsState: ModelsState?
    @Published private(set) var lastError: String?
    /// Event-stream health: false while the long-poll loop is retrying
    /// after a failure. The sidecar process can stay alive (phase stays
    /// `.running`) while events stop flowing, so the UI needs this to tell
    /// "connected but silent" from "receiving events".
    @Published private(set) var eventsHealthy: Bool = true
    /// Last `sessions:list` refresh failure; nil while healthy and when an
    /// older sidecar simply lacks the channel.
    @Published private(set) var sessionsError: String?
    /// Last `models:state` refresh failure; same compatibility rule.
    @Published private(set) var modelsError: String?

    /// Extra event subscribers (terminal, services, …) keyed by token.
    /// Handlers run on the main actor, in subscription order per channel.
    private var eventSubscribers: [UUID: (channel: String, handler: (JSONValue) -> Void)] = [:]

    private var process: Process?
    private var stdinPipe: Pipe?
    private var client: RallyClient?
    private var eventTask: Task<Void, Never>?
    private var restartTask: Task<Void, Never>?
    private var handshakeTask: Task<Void, Never>?
    private var restartAttempt = 0
    private var shuttingDown = false
    private var stdoutBuffer = Data()
    /// The runtime emits one `chat:event` per streamed token. Publishing each
    /// one re-lays out the whole window (every EnvironmentObject consumer), so
    /// chat state is coalesced to at most one publication per frame instead.
    private var pendingChatState: ChatState?
    private var chatFlushTask: Task<Void, Never>?

    var isRunning: Bool {
        if case .running = phase { return true }
        return false
    }

    func start() {
        guard process == nil else { return }
        shuttingDown = false
        phase = restartAttempt == 0 ? .starting : .restarting(attempt: restartAttempt)
        do {
            try launch()
            startHandshakeWatchdog()
        } catch {
            lastError = error.localizedDescription
            scheduleRestart()
        }
    }

    /// Manual recovery for a failed/starting sidecar. Keeps the existing
    /// restart budget reset so the retry is a fresh attempt, not attempt 6.
    func retry() {
        stop()
        restartAttempt = 0
        shuttingDown = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            self?.start()
        }
    }

    func clearLastError() {
        lastError = nil
    }

    private func startHandshakeWatchdog() {
        handshakeTask?.cancel()
        handshakeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, let self, self.client == nil else { return }
            let message = "sidecar 启动超时（15 秒内没有返回握手信息）"
            self.lastError = message
            self.phase = .failed(message)
            self.shuttingDown = true
            if let process = self.process, process.isRunning {
                process.terminate()
            }
        }
    }

    func stop() {
        shuttingDown = true
        handshakeTask?.cancel()
        handshakeTask = nil
        restartTask?.cancel()
        eventTask?.cancel()
        // Closing stdin is the sidecar's graceful-shutdown signal; SIGTERM is
        // the backstop if it does not exit promptly.
        try? stdinPipe?.fileHandleForWriting.close()
        stdinPipe = nil
        if let process, process.isRunning {
            let pid = process.processIdentifier
            DispatchQueue.global().asyncAfter(deadline: .now() + 3) {
                if kill(pid, 0) == 0 { kill(pid, SIGTERM) }
            }
        }
        process = nil
        client = nil
        phase = .stopped
    }

    func refresh() async {
        guard let client else { return }
        do {
            appInfo = try await client.rpc("app:info")
            workspaceState = try await client.rpc("workspace:state")
            identityState = try await client.rpc("identity:state")
            chatState = try await client.rpc("chat:state").decoded(ChatState.self)
            pendingChatState = nil
            taskBoard = try await client.rpc("tasks:state").decoded(TaskBoard.self)
            modelsState = try await client.rpc("models:state").decoded(ModelsState.self)
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
        await refreshSessions()
    }

    /// Generic RPC passthrough for channels without a typed wrapper yet
    /// (connections, terminal, models, …). Channel names and argument
    /// shapes are the shared contract in src/shared/ipc.ts; the sidecar
    /// rejects unknown channels. Throws SidecarError.notRunning before the
    /// handshake completes or after a crash, so callers can distinguish
    /// "not ready" from a channel-level failure.
    func rpc(_ channel: String, _ args: [JSONValue] = []) async throws -> JSONValue {
        guard let client else { throw SidecarError.notRunning }
        return try await client.rpc(channel, args: args)
    }

    /// Subscribe to one event channel (e.g. "terminal:event",
    /// "services:event"). Returns a token for unsubscribe(_:). Events are
    /// also still applied to the typed state above; subscribing does not
    /// consume them. Note the sidecar keeps only a bounded event buffer,
    /// so a subscriber that is not yet registered can miss events.
    @discardableResult
    func subscribe(channel: String, handler: @escaping (JSONValue) -> Void) -> UUID {
        let token = UUID()
        eventSubscribers[token] = (channel, handler)
        return token
    }

    func unsubscribe(_ token: UUID) {
        eventSubscribers[token] = nil
    }

    /// Pull the history-conversation list (`sessions:list`, sidecar-only).
    /// Failure is non-fatal: an older sidecar without the channel leaves
    /// the previous list in place instead of breaking refresh(). A real
    /// failure (channel present but call failed) is no longer silent — it
    /// sets `sessionsError` so the nav can show it.
    /// There is no switch-to-past-conversation channel in the runtime —
    /// the main agent owns exactly one live conversation and past ones
    /// are retained history only — so this list is display/search data,
    /// not a switcher, until the runtime grows that operation.
    func refreshSessions() async {
        guard let client else { return }
        do {
            let value = try await client.rpc("sessions:list")
            guard let decoded = value.decoded([SessionSummary].self) else {
                sessionsError = "历史会话数据格式异常"
                return
            }
            sessions = decoded
            sessionsError = nil
        } catch let error as RallyClientError {
            // An older runtime without the channel answers the fixed
            // "不支持此操作" (sidecar.ts PublicError); that is a
            // compatibility no-op, not a failure.
            if case .http(_, "不支持此操作") = error {
                sessionsError = nil
                return
            }
            sessionsError = error.localizedDescription
        } catch {
            sessionsError = error.localizedDescription
        }
    }

    /// Switch the live conversation's model (`models:select`, argument
    /// shape is SelectModelInput in src/shared/models.ts). The channel
    /// returns the refreshed ChatState, so the top-bar label and the chat
    /// state update without another round trip; the picker list is then
    /// re-fetched so the active checkmark follows. Returns false with
    /// lastError set when the runtime rejects the selection.
    @discardableResult
    func selectModel(provider: String, model: String, thinkingLevel: String?) async -> Bool {
        var payload: [String: JSONValue] = [
            "provider": .string(provider),
            "model": .string(model),
        ]
        if let thinkingLevel { payload["thinkingLevel"] = .string(thinkingLevel) }
        do {
            let value = try await rpc("models:select", [.object(payload)])
            if let state = value.decoded(ChatState.self) { chatState = state }
            await refreshModels()
            lastError = nil
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    /// Re-read `models:state`; an older runtime without the channel leaves
    /// the previous list in place, while a real failure sets `modelsError`
    /// so the picker can say why the list is stale.
    func refreshModels() async {
        guard let client else { return }
        do {
            let value = try await client.rpc("models:state")
            guard let decoded = value.decoded(ModelsState.self) else {
                modelsError = "模型列表数据格式异常"
                return
            }
            modelsState = decoded
            modelsError = nil
        } catch let error as RallyClientError {
            if case .http(_, "不支持此操作") = error {
                modelsError = nil
                return
            }
            modelsError = error.localizedDescription
        } catch {
            modelsError = error.localizedDescription
        }
    }

    /// Send a chat message. `attachments` are resource IDs previously
    /// uploaded through the resources channels (chat:send's second
    /// argument is string[] of IDs in ipc.ts, not file paths); empty
    /// text with attachments is a valid send, matching the runtime.
    /// Returns false (with lastError set) when the send did not go
    /// through, so the composer can keep the draft instead of clearing it.
    @discardableResult
    func send(_ text: String, attachments: [String] = []) async -> Bool {
        guard let client,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
        else { return false }
        do {
            var args: [JSONValue] = [.string(text)]
            if !attachments.isEmpty {
                args.append(.array(attachments.map { .string($0) }))
            }
            _ = try await client.rpc("chat:send", args: args)
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    /// Upload one local file through resources:begin/append/complete and
    /// return the resource ID for chat:send attachments. Chunks are
    /// 512 KiB of base64 because the sidecar RPC body is capped at
    /// 1 MiB (cloud/http.ts readBody); the store itself allows 1 MiB
    /// binary chunks over Electron IPC. A failed upload is cancelled
    /// best-effort so it does not count against the pending limit.
    func uploadAttachment(path: String) async throws -> String {
        guard let client else { throw SidecarError.notRunning }
        let url = URL(fileURLWithPath: path)
        let attributes = try FileManager.default.attributesOfItem(atPath: path)
        let size = (attributes[.size] as? NSNumber)?.int64Value ?? 0
        let begin = try await client.rpc("resources:begin", args: [
            .object(["name": .string(url.lastPathComponent),
                     "size": .number(Double(size))]),
        ])
        guard let uploadID = begin["id"]?.stringValue else {
            throw NSError(domain: "RallyMac", code: 4, userInfo: [
                NSLocalizedDescriptionKey: "上传初始化失败：sidecar 未返回上传编号",
            ])
        }
        do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            var offset: Int64 = 0
            while offset < size {
                guard let chunk = try handle.read(upToCount: 512 * 1024),
                      !chunk.isEmpty else {
                    throw NSError(domain: "RallyMac", code: 5, userInfo: [
                        NSLocalizedDescriptionKey: "读取附件失败：\(url.lastPathComponent)",
                    ])
                }
                _ = try await client.rpc("resources:append", args: [
                    .string(uploadID),
                    .number(Double(offset)),
                    .string(chunk.base64EncodedString()),
                ])
                offset += Int64(chunk.count)
            }
            let resource = try await client.rpc(
                "resources:complete", args: [.string(uploadID)])
            guard let resourceID = resource["id"]?.stringValue else {
                throw NSError(domain: "RallyMac", code: 6, userInfo: [
                    NSLocalizedDescriptionKey: "上传完成但未返回资源编号",
                ])
            }
            return resourceID
        } catch {
            _ = try? await client.rpc("resources:cancel", args: [.string(uploadID)])
            throw error
        }
    }

    /// Abort the streaming reply. Returns false with lastError set when
    /// the abort never reached the runtime, so the composer can show the
    /// failure instead of leaving a spinner nobody can stop.
    @discardableResult
    func stopChat() async -> Bool {
        guard let client else {
            lastError = SidecarError.notRunning.localizedDescription
            return false
        }
        do {
            _ = try await client.rpc("chat:abort")
            lastError = nil
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    /// New conversation (chat:newConversation, no args). Refresh after so
    /// the UI reflects the cleared state even if the event is missed.
    func newConversation() async {
        guard let client else {
            lastError = SidecarError.notRunning.localizedDescription
            return
        }
        do {
            _ = try await client.rpc("chat:newConversation")
            chatState = try await client.rpc("chat:state").decoded(ChatState.self)
            pendingChatState = nil
            lastError = nil
            await refreshSessions()
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Compact context without clearing (chat:reset, no args).
    func compactChat() async {
        guard let client else {
            lastError = SidecarError.notRunning.localizedDescription
            return
        }
        do {
            _ = try await client.rpc("chat:reset")
            chatState = try await client.rpc("chat:state").decoded(ChatState.self)
            pendingChatState = nil
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }

    func taskDetail(_ taskId: String) async -> TaskDetailResult {
        guard let client else {
            return .failed(SidecarError.notRunning.localizedDescription)
        }
        do {
            let value = try await client.rpc("tasks:detail", args: [.string(taskId)])
            guard let task = value.decoded(TaskSummary.self) else {
                return .failed("任务数据格式异常")
            }
            return .found(task)
        } catch let error as RallyClientError {
            // The runtime answers a missing task with 404
            // "任务不存在或已删除" (business.ts PublicError).
            if case .http(404, _) = error { return .notFound }
            return .failed(error.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    func approveTask(_ taskId: String) async {
        await taskAction("tasks:approve", taskId)
    }

    func cancelTask(_ taskId: String) async {
        await taskAction("tasks:cancel", taskId)
    }

    private func taskAction(_ channel: String, _ taskId: String) async {
        lastError = nil
        guard let client else {
            lastError = SidecarError.notRunning.localizedDescription
            return
        }
        do {
            let board = try await client.rpc(channel, args: [.string(taskId)])
            if let decoded = board.decoded(TaskBoard.self) { taskBoard = decoded }
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }

    func updateIdentityName(_ name: String) async {
        guard let client else {
            lastError = SidecarError.notRunning.localizedDescription
            return
        }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            lastError = "名字不能为空"
            return
        }
        do {
            identityState = try await client.rpc(
                "identity:update", args: [.object(["name": .string(trimmed)])])
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }

    // MARK: - Launch

    private struct LaunchTarget {
        let node: URL
        let entry: URL
    }

    private func resolveTarget() throws -> LaunchTarget {
        let env = ProcessInfo.processInfo.environment
        if let node = env["RALLY_SIDECAR_NODE"], let entry = env["RALLY_SIDECAR_ENTRY"] {
            return LaunchTarget(node: URL(fileURLWithPath: node), entry: URL(fileURLWithPath: entry))
        }
        guard let resources = Bundle.main.resourceURL else {
            throw NSError(domain: "RallyMac", code: 1, userInfo: [NSLocalizedDescriptionKey: "找不到应用资源目录"])
        }
        let node = resources.appendingPathComponent("sidecar/node")
        let entry = resources.appendingPathComponent("sidecar/server/src/main/sidecar.ts")
        guard FileManager.default.isExecutableFile(atPath: node.path),
              FileManager.default.fileExists(atPath: entry.path)
        else {
            throw NSError(domain: "RallyMac", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "应用包内缺少 sidecar（node 或 server）。开发模式请设置 RALLY_SIDECAR_NODE 与 RALLY_SIDECAR_ENTRY。",
            ])
        }
        return LaunchTarget(node: node, entry: entry)
    }

    private func launch() throws {
        let target = try resolveTarget()
        let token = try Self.randomToken()
        let vaultKey = try VaultKey.loadOrCreate()

        let process = Process()
        process.executableURL = target.node
        process.arguments = [target.entry.path]
        var environment = ProcessInfo.processInfo.environment
        environment["RALLY_DESKTOP"] = "swift"
        if let resources = Bundle.main.resourceURL {
            let sidecar = resources.appendingPathComponent("sidecar")
            if FileManager.default.fileExists(atPath: sidecar.path) {
                environment["RALLY_BUILTIN_SKILLS_DIR"] = sidecar.appendingPathComponent("skills").path
                environment["RALLY_EXTERNAL_AGENTS_DIR"] = sidecar.appendingPathComponent("server/external-agents").path
            }
        }
        process.environment = environment

        let stdin = Pipe()
        let stdout = Pipe()
        let stderr = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = stderr

        stdoutBuffer = Data()
        stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            Task { @MainActor in self?.consumeStdout(data, token: token) }
        }
        stderr.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            guard !data.isEmpty, let text = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor in print("[sidecar] \(text.trimmingCharacters(in: .whitespacesAndNewlines))") }
        }
        let launched = process
        process.terminationHandler = { [weak self, weak launched] finished in
            Task { @MainActor in
                // A retry starts a new process before the old one finishes
                // unwinding; the old handler must not clear the new state.
                guard let self, self.process === launched else { return }
                self.handleTermination(status: finished.terminationStatus)
            }
        }

        try process.run()
        self.process = process
        self.stdinPipe = stdin

        let config: JSONValue = .object([
            "token": .string(token),
            "vaultKey": .string(vaultKey.base64URLEncoded),
        ])
        var line = try JSONEncoder().encode(config)
        line.append(UInt8(ascii: "\n"))
        try stdin.fileHandleForWriting.write(contentsOf: line)
    }

    private func consumeStdout(_ data: Data, token: String) {
        stdoutBuffer.append(data)
        while let newline = stdoutBuffer.firstIndex(of: UInt8(ascii: "\n")) {
            let lineData = stdoutBuffer.subdata(in: stdoutBuffer.startIndex..<newline)
            stdoutBuffer.removeSubrange(stdoutBuffer.startIndex...newline)
            guard let line = String(data: lineData, encoding: .utf8), !line.isEmpty else { continue }
            if let handshake = try? JSONDecoder().decode(JSONValue.self, from: lineData),
               case .number(let port)? = handshake["port"],
               case .number(let pid)? = handshake["pid"] {
                handshakeTask?.cancel()
                handshakeTask = nil
                phase = .running(port: Int(port), pid: Int32(pid))
                restartAttempt = 0
                client = RallyClient(
                    baseURL: URL(string: "http://127.0.0.1:\(Int(port))")!,
                    token: token
                )
                print("[sidecar] ready on port \(Int(port)), pid \(Int(pid))")
                startEventLoop()
                Task { await refresh() }
            } else {
                print("[sidecar] \(line)")
            }
        }
    }

    private func handleTermination(status: Int32) {
        process = nil
        stdinPipe = nil
        client = nil
        handshakeTask?.cancel()
        handshakeTask = nil
        eventTask?.cancel()
        guard !shuttingDown else {
            // A failed handshake already published the reason; do not
            // overwrite it with a generic "stopped" state.
            if case .failed = phase { return }
            phase = .stopped
            return
        }
        print("[sidecar] exited (status \(status)), restarting")
        scheduleRestart()
    }

    private func scheduleRestart() {
        restartAttempt += 1
        guard restartAttempt <= 5 else {
            phase = .failed(lastError ?? "sidecar 多次启动失败")
            return
        }
        phase = .restarting(attempt: restartAttempt)
        let delay = min(pow(2.0, Double(restartAttempt)), 30.0)
        restartTask?.cancel()
        restartTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.start()
        }
    }

    // MARK: - Events

    private func startEventLoop() {
        eventTask?.cancel()
        guard let client else { return }
        eventTask = Task { [weak self] in
            var epoch = ""
            var seq = 0
            while !Task.isCancelled {
                do {
                    let batch = try await client.events(epoch: epoch, seq: seq)
                    self?.eventsHealthy = true
                    epoch = batch.epoch
                    seq = batch.seq
                    for event in batch.events {
                        self?.apply(event)
                    }
                } catch {
                    if Task.isCancelled { return }
                    // The process may still be alive: report the silent
                    // stream instead of leaving the UI claiming "待命".
                    self?.eventsHealthy = false
                    print("[sidecar] event stream interrupted: \(error.localizedDescription)")
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
            }
        }
    }

    private func apply(_ event: RallyEvent) {
        for subscriber in eventSubscribers.values where subscriber.channel == event.channel {
            subscriber.handler(event.data)
        }
        switch event.channel {
        case "workspace:event":
            workspaceState = event.data
        case "identity:changed":
            identityState = event.data
        case "chat:event":
            applyChat(event.data)
        case "task:event":
            applyTask(event.data)
        default:
            break
        }
    }

    private func applyChat(_ data: JSONValue) {
        // Compute on top of the not-yet-published state so coalescing can
        // never drop a token that arrived between two frames.
        let base = pendingChatState ?? chatState
        switch data["type"]?.stringValue {
        case "snapshot":
            if let state = data["state"]?.decoded(ChatState.self) { queueChat(state) }
        case "message":
            guard let line = data["message"]?.decoded(ChatLine.self), let state = base else { return }
            var messages = state.messages
            if let index = messages.firstIndex(where: { $0.id == line.id }) {
                messages[index] = line
            } else {
                messages.append(line)
            }
            queueChat(ChatState(messages: messages, header: state.header, busy: state.busy, model: state.model, notice: state.notice, conversation: state.conversation))
        case "busy":
            guard let state = base, case .bool(let busy)? = data["busy"] else { return }
            queueChat(ChatState(messages: state.messages, header: state.header, busy: busy, model: state.model, notice: state.notice, conversation: state.conversation))
        case "header":
            guard let state = base, let header = data["header"]?.decoded(ChatHeader.self) else { return }
            queueChat(ChatState(messages: state.messages, header: header, busy: state.busy, model: state.model, notice: state.notice, conversation: state.conversation))
        default:
            break
        }
    }

    /// Publish chat state at most once per frame; further events merge into
    /// the pending value until the flush runs.
    private func queueChat(_ state: ChatState) {
        pendingChatState = state
        guard chatFlushTask == nil else { return }
        chatFlushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 16_000_000)
            guard let self, !Task.isCancelled else { return }
            self.chatFlushTask = nil
            guard let pending = self.pendingChatState else { return }
            self.pendingChatState = nil
            if self.chatState != pending { self.chatState = pending }
        }
    }

    private func applyTask(_ data: JSONValue) {
        switch data["type"]?.stringValue {
        case "snapshot", "deleted":
            if let board = data["board"]?.decoded(TaskBoard.self) { taskBoard = board }
        case "task":
            guard let task = data["task"]?.decoded(TaskSummary.self), let board = taskBoard else { return }
            var tasks = board.tasks
            if let index = tasks.firstIndex(where: { $0.id == task.id }) {
                tasks[index] = task
            } else {
                tasks.append(task)
            }
            taskBoard = TaskBoard(tasks: tasks, active: board.active, limit: board.limit, autoApprove: board.autoApprove)
        default:
            break
        }
    }

    private static func randomToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw NSError(domain: "RallyMac", code: 3, userInfo: [NSLocalizedDescriptionKey: "生成会话令牌失败"])
        }
        return Data(bytes).base64URLEncoded
    }
}
