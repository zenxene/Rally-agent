import SwiftUI

// MARK: - RPC seam
//
// All connection channels go through SidecarManager's generic
// rpc(_:_:) passthrough; channel names/shapes are src/shared/ipc.ts.

/// One connection card's live state, parsed from the channel payloads
/// (src/shared/connections.ts / ssh.ts shapes).
struct ConnectionCardState: Equatable {
    var status: String = "disconnected"
    var detail: String = ""
    var error: String?
    var paired: Bool = false
    var pairingCode: String?
    var tools: Bool = false
    var loaded: Bool = false
}

struct SshServerRow: Identifiable, Equatable {
    let id: String
    let name: String
    let host: String
    let enabled: Bool
    let checked: Bool
}

private struct ConnectionCards {
    var feishu = ConnectionCardState()
    var qqMail = ConnectionCardState()
    var qqBot = ConnectionCardState()
}

private struct ConnectionDrafts {
    var feishuAppId = ""
    var feishuSecret = ""
    var qqAppId = ""
    var qqSecret = ""
    var mailAddress = ""
    var mailCode = ""
    var sshName = ""
    var sshHost = ""
    var sshPort = "22"
    var sshUser = ""
    var sshAuth = "password"
    var sshSecret = ""
}

private struct ConnectionUIState {
    var busyCard: String?
    var expandedCard: String?
    var banner: String?
    var credentialFormFor: String?
    var confirmDisconnect: String?
    var confirmSshDisable: String?
}

enum ConnectionsPolling {
    /// A hidden tab or a background app must not keep the 2-second
    /// connectors:* poll alive.
    static func shouldPoll(isActive: Bool, sceneActive: Bool) -> Bool {
        isActive && sceneActive
    }
}

/// Connections page (P1): Feishu / QQ mail / SSH / QQ cards, radius 26,
/// 44pt brand tiles, status dot + text, real action buttons per state.
/// Credential entry is deliberately not a plaintext form here: the
/// expanded manage area explains where credentials are entered and
/// offers retry / pair / verify / disconnect only.
struct ConnectionsView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    /// `WorkSurfaceView` keeps every tab alive in a ZStack; this flag is
    /// what tells the hidden connections tab to stop polling.
    var isActive: Bool = true
    @State private var cards = ConnectionCards()
    @State private var drafts = ConnectionDrafts()
    @State private var ui = ConnectionUIState()
    @State private var sshServers: [SshServerRow] = []
    @State private var sshLoaded = false

    private var feishu: ConnectionCardState {
        get { cards.feishu }
        nonmutating set { cards.feishu = newValue }
    }
    private var qqMail: ConnectionCardState {
        get { cards.qqMail }
        nonmutating set { cards.qqMail = newValue }
    }
    private var qqBot: ConnectionCardState {
        get { cards.qqBot }
        nonmutating set { cards.qqBot = newValue }
    }
    private var busyCard: String? {
        get { ui.busyCard }
        nonmutating set { ui.busyCard = newValue }
    }
    private var expandedCard: String? {
        get { ui.expandedCard }
        nonmutating set { ui.expandedCard = newValue }
    }
    private var banner: String? {
        get { ui.banner }
        nonmutating set { ui.banner = newValue }
    }
    private var credentialFormFor: String? {
        get { ui.credentialFormFor }
        nonmutating set { ui.credentialFormFor = newValue }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("连接")
                            .font(DesignTokens.fontTitle)
                        Text("让 Rally 通过飞书、QQ、邮箱和 SSH 与你协作")
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                    }
                    Spacer()
                    Button {
                        Task { await refreshAll() }
                    } label: {
                        Label("刷新状态", systemImage: "arrow.clockwise")
                            .font(DesignTokens.fontCaptionPlus)
                    }
                    .buttonStyle(.bordered)
                    .disabled(busyCard != nil)
                }
                if let banner {
                    Text(banner)
                        .font(DesignTokens.fontCaptionPlus)
                        .foregroundStyle(theme.onWarnContainer)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(theme.warnContainer)
                        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
                }
                imCard(id: "feishu", title: "飞书", glyph: "飞",
                       brand: Color(hex: "#3370FF"), state: feishu,
                       appId: $drafts.feishuAppId, secret: $drafts.feishuSecret,
                       saveChannel: "feishu:save",
                       retryChannel: "feishu:retry", pairChannel: "feishu:pair",
                       disconnectChannel: "feishu:disconnect")
                qqMailCard
                sshCard
                imCard(id: "qqbot", title: "QQ", glyph: "Q",
                       brand: Color(hex: "#12B7F5"), state: qqBot,
                       appId: $drafts.qqAppId, secret: $drafts.qqSecret,
                       saveChannel: "qqbot:save",
                       retryChannel: "qqbot:retry", pairChannel: "qqbot:pair",
                       disconnectChannel: "qqbot:disconnect")
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task(id: ConnectionsPolling.shouldPoll(isActive: isActive,
                                               sceneActive: scenePhase == .active)) {
            guard ConnectionsPolling.shouldPoll(isActive: isActive,
                                                sceneActive: scenePhase == .active) else {
                return
            }
            await refreshAll()
            // Connection transitions happen inside the runtime (websocket
            // handshake, pairing, tool grants), so this page polls only
            // while its tab is visible and the app is foreground.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                if Task.isCancelled { break }
                await refreshAll(resetBanner: false)
            }
        }
        .confirmationDialog(
            "断开连接？",
            isPresented: Binding(
                get: { ui.confirmDisconnect != nil },
                set: { if !$0 { ui.confirmDisconnect = nil } }),
            titleVisibility: .visible,
            presenting: ui.confirmDisconnect
        ) { card in
            Button("断开", role: .destructive) {
                ui.confirmDisconnect = nil
                Task {
                    switch card {
                    case "feishu": await perform("feishu", "feishu:disconnect")
                    case "qqmail": await perform("qqmail", "qqmail:disconnect")
                    case "qqbot": await perform("qqbot", "qqbot:disconnect")
                    default: break
                    }
                }
            }
            Button("取消", role: .cancel) { ui.confirmDisconnect = nil }
        } message: { card in
            Text("断开「\(cardTitle(card))」后，依赖它的对话工具会立即失效；可以稍后重新连接。")
        }
        .confirmationDialog(
            "停用这台 SSH 服务器？",
            isPresented: Binding(
                get: { ui.confirmSshDisable != nil },
                set: { if !$0 { ui.confirmSshDisable = nil } }),
            titleVisibility: .visible
        ) {
            Button("停用", role: .destructive) {
                guard let id = ui.confirmSshDisable else { return }
                ui.confirmSshDisable = nil
                Task {
                    await perform("ssh", "ssh:update",
                                  args: [.string(id), .bool(false)])
                }
            }
            Button("取消", role: .cancel) { ui.confirmSshDisable = nil }
        } message: {
            Text("停用后，使用这台服务器的任务不能再连接；可以稍后重新启用。")
        }
    }

    private func cardTitle(_ id: String) -> String {
        switch id {
        case "feishu": return "飞书"
        case "qqmail": return "QQ 邮箱"
        case "qqbot": return "QQ"
        default: return id
        }
    }

    // MARK: Cards

    private func imCard(id: String, title: String, glyph: String, brand: Color,
                        state: ConnectionCardState,
                        appId: Binding<String>, secret: Binding<String>,
                        saveChannel: String, retryChannel: String,
                        pairChannel: String, disconnectChannel: String) -> some View {
        cardShell(id: id, title: title, glyph: glyph, brand: brand,
                  status: state.status, detail: state.detail, error: state.error,
                  loaded: state.loaded) {
            if state.status == "connected" && !state.paired {
                actionButton(id, "配对", prominent: true) {
                    await perform(id, pairChannel)
                }
            } else if state.status == "connected" {
                actionButton(id, "管理") { toggleExpanded(id) }
            } else {
                // Nothing is stored yet: opening the form is the only useful
                // action, retrying without credentials does nothing.
                actionButton(id, state.detail.isEmpty ? "配置" : "重新连接", prominent: true) {
                    if state.detail.isEmpty {
                        toggleExpanded(id)
                    } else {
                        await perform(id, retryChannel)
                    }
                }
            }
            if state.status != "disconnected" {
                actionButton(id, "断开") { ui.confirmDisconnect = id }
            }
        } expanded: {
            VStack(alignment: .leading, spacing: 10) {
                if state.status == "connected" {
                    if id == "feishu" && state.paired {
                        HStack(spacing: 10) {
                            Text("在对话中使用飞书工具")
                                .font(DesignTokens.fontLabel)
                            Toggle("", isOn: Binding(
                                get: { state.tools },
                                set: { enabled in
                                    Task {
                                        await perform("feishu", "feishu:tools",
                                                      args: [.bool(enabled)])
                                    }
                                }))
                                .toggleStyle(.switch)
                                .labelsHidden()
                            Spacer()
                        }
                        Text(state.tools
                             ? "工具已授权：新建对话后可以读取飞书文档、知识库与多维表格。"
                             : "开启后，新建对话里才能读取飞书文档、知识库与多维表格。")
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                            .lineSpacing(2)
                    } else if let code = state.pairingCode {
                        Text("在飞书里给机器人发送 /pair \(code) 完成配对；配对后即可开启对话工具。")
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                            .textSelection(.enabled)
                            .lineSpacing(2)
                    }
                }
                if state.status != "connected" || credentialFormFor == id {
                    labeledField("App ID", text: appId)
                    labeledField("App Secret", text: secret, secure: true)
                    HStack(spacing: 10) {
                        Button("保存并连接") {
                            Task {
                                await saveImAndRetry(id, appId: appId, secret: secret,
                                                     saveChannel: saveChannel,
                                                     retryChannel: retryChannel)
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(appId.wrappedValue.isEmpty
                                  || secret.wrappedValue.isEmpty
                                  || busyCard != nil)
                        Text("凭据只写入本机保险库，保存成功后输入框会清空。")
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                    }
                } else {
                    Button(credentialFormFor == id ? "收起凭据" : "更换凭据") {
                        credentialFormFor = credentialFormFor == id ? nil : id
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
        }
    }

    private var qqMailCard: some View {
        cardShell(id: "qqmail", title: "QQ 邮箱", glyph: "@",
                  brand: Color(hex: "#F5A623"), status: qqMail.status,
                  detail: qqMail.detail, error: qqMail.error,
                  loaded: qqMail.loaded) {
            if qqMail.status == "connected" {
                actionButton("qqmail", "管理") { toggleExpanded("qqmail") }
            } else {
                actionButton("qqmail", qqMail.detail.isEmpty ? "配置" : "验证连接",
                             prominent: true) {
                    if qqMail.detail.isEmpty {
                        toggleExpanded("qqmail")
                    } else {
                        await perform("qqmail", "qqmail:verify")
                    }
                }
            }
            if qqMail.status != "disconnected" {
                actionButton("qqmail", "断开") {
                    ui.confirmDisconnect = "qqmail"
                }
            }
        } expanded: {
            VStack(alignment: .leading, spacing: 8) {
                if qqMail.status != "connected" || credentialFormFor == "qqmail" {
                    labeledField("邮箱地址", text: $drafts.mailAddress)
                    labeledField("授权码", text: $drafts.mailCode, secure: true)
                    HStack(spacing: 10) {
                        Button("保存并验证") {
                            Task { await saveMailAndVerify() }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(drafts.mailAddress.isEmpty || drafts.mailCode.isEmpty || busyCard != nil)
                        Text("QQ 邮箱使用授权码，不是登录密码；凭据存入本机保险库。")
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                    }
                } else {
                    Button(credentialFormFor == "qqmail" ? "收起凭据" : "更换凭据") {
                        credentialFormFor = credentialFormFor == "qqmail" ? nil : "qqmail"
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
        }
    }

    private var sshCard: some View {
        let enabled = sshServers.filter { $0.enabled }.count
        let verified = sshServers.filter { $0.enabled && $0.checked }.count
        return cardShell(id: "ssh", title: "SSH", glyph: ">_",
                         brand: Color(hex: "#3B6C4E"),
                         status: !sshLoaded ? "disconnected"
                             : verified > 0 ? "connected"
                             : enabled > 0 ? "enabled" : "disconnected",
                         detail: sshLoaded
                             ? "\(sshServers.count) 台服务器 · \(enabled) 台启用 · \(verified) 台已验证"
                             : "",
                         error: nil, loaded: sshLoaded) {
            actionButton("ssh", "管理", prominent: sshServers.isEmpty) {
                toggleExpanded("ssh")
            }
        } expanded: {
            VStack(alignment: .leading, spacing: 8) {
                labeledField("名称", text: $drafts.sshName)
                labeledField("主机", text: $drafts.sshHost)
                labeledField("端口", text: $drafts.sshPort)
                labeledField("用户名", text: $drafts.sshUser)
                HStack(spacing: 8) {
                    Text("认证方式")
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onSurfaceVariant)
                        .frame(width: 84, alignment: .leading)
                    Picker("", selection: $drafts.sshAuth) {
                        Text("密码").tag("password")
                        Text("私钥").tag("privateKey")
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(maxWidth: 200)
                }
                labeledField(drafts.sshAuth == "password" ? "密码" : "私钥内容",
                             text: $drafts.sshSecret,
                             secure: drafts.sshAuth == "password")
                HStack(spacing: 10) {
                    Button("添加服务器") {
                        Task { await saveSsh() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(drafts.sshName.isEmpty || drafts.sshHost.isEmpty || drafts.sshUser.isEmpty
                              || busyCard != nil)
                    Text("凭据存入本机保险库；保存后可在下方列表中验证连接。")
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onSurfaceVariant)
                }
                if !sshServers.isEmpty {
                    Divider().opacity(0.5)
                    ForEach(sshServers) { server in
                        HStack(spacing: 8) {
                            Circle()
                                .fill(server.enabled ? theme.ok : theme.outline)
                                .frame(width: 8, height: 8)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(server.name).font(DesignTokens.fontLabel)
                                Text(server.host)
                                    .font(DesignTokens.fontCaption)
                                    .foregroundStyle(theme.onSurfaceVariant)
                            }
                            Spacer()
                            Button(server.checked ? "重新验证" : "验证") {
                                Task {
                                    await perform("ssh", "ssh:verify",
                                                  args: [.string(server.id)])
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(busyCard != nil)
                            Button(server.enabled ? "停用" : "启用") {
                                if server.enabled {
                                    ui.confirmSshDisable = server.id
                                } else {
                                    Task {
                                        await perform("ssh", "ssh:update",
                                                      args: [.string(server.id), .bool(true)])
                                    }
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(busyCard != nil)
                        }
                    }
                }
            }
        }
    }

    private func cardShell<Actions: View, Expanded: View>(
        id: String, title: String, glyph: String, brand: Color,
        status: String, detail: String, error: String?, loaded: Bool,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder expanded: () -> Expanded
    ) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                Text(glyph)
                    .font(.system(size: 18, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(brand)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(DesignTokens.fontBodyPlus.weight(.semibold))
                    HStack(spacing: 6) {
                        Circle().fill(statusColor(status, loaded: loaded))
                            .frame(width: 8, height: 8)
                            .accessibilityHidden(true)
                        Text(statusLabel(status, loaded: loaded))
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                        if !detail.isEmpty {
                            Text(detail)
                                .font(DesignTokens.fontCaption)
                                .foregroundStyle(theme.onSurfaceVariant.opacity(0.8))
                                .lineLimit(1)
                        }
                    }
                    if let error, !error.isEmpty {
                        Text(error)
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.error)
                            .lineLimit(2)
                    }
                }
                Spacer()
                if busyCard == id {
                    ProgressView().controlSize(.small)
                }
                actions()
            }
            if expandedCard == id {
                Divider().opacity(0.5)
                expanded()
            }
        }
        .padding(16)
        .background(theme.surfaceContainerLowest.opacity(0.92))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusComposer))
        .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusComposer)
            .stroke(theme.outlineVariant.opacity(0.45), lineWidth: 1))
    }

    private func actionButton(_ card: String, _ title: String,
                              prominent: Bool = false,
                              action: @escaping () async -> Void) -> some View {
        Button(title) { Task { await action() } }
            .buttonStyle(.bordered)
            .tint(prominent ? theme.primary : nil)
            .disabled(busyCard != nil)
    }

    private func manageNote(_ text: String) -> some View {
        Text(text)
            .font(DesignTokens.fontCaptionPlus)
            .foregroundStyle(theme.onSurfaceVariant)
            .lineSpacing(3)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func toggleExpanded(_ id: String) {
        expandedCard = expandedCard == id ? nil : id
    }

    private func statusLabel(_ status: String, loaded: Bool) -> String {
        guard loaded else { return "状态未获取" }
        switch status {
        case "connected": return "已连接"
        case "enabled": return "已启用，未验证"
        case "connecting": return "连接中"
        case "reconnecting": return "重连中"
        case "checking": return "验证中"
        case "error": return "连接异常"
        default: return "未连接"
        }
    }

    private func statusColor(_ status: String, loaded: Bool) -> Color {
        guard loaded else { return theme.outline }
        switch status {
        case "connected": return theme.ok
        case "enabled": return theme.warn
        case "connecting", "reconnecting", "checking": return theme.warn
        case "error": return theme.error
        default: return theme.outline
        }
    }

    // MARK: Data

    private func refreshAll(resetBanner: Bool = true) async {
        if resetBanner { banner = nil }
        do {
            feishu = parseIm(try await sidecar.rpc("feishu:state"))
            qqMail = parseMail(try await sidecar.rpc("qqmail:state"))
            sshServers = parseSsh(try await sidecar.rpc("ssh:state"))
            sshLoaded = true
            qqBot = parseIm(try await sidecar.rpc("qqbot:state"))
        } catch {
            banner = error.localizedDescription
        }
    }

    private func perform(_ card: String, _ channel: String,
                         args: [JSONValue] = []) async {
        busyCard = card
        banner = nil
        do {
            _ = try await sidecar.rpc(channel, args)
            await refreshAll()
        } catch {
            banner = error.localizedDescription
        }
        busyCard = nil
    }

    /// Save IM bot credentials into the vault, clear the plaintext fields,
    /// then start the connection with the freshly stored secret.
    private func saveImAndRetry(_ card: String, appId: Binding<String>,
                                secret: Binding<String>, saveChannel: String,
                                retryChannel: String) async {
        busyCard = card
        banner = nil
        do {
            _ = try await sidecar.rpc(saveChannel, [.object([
                "appId": .string(appId.wrappedValue.trimmingCharacters(in: .whitespaces)),
                "appSecret": .string(secret.wrappedValue.trimmingCharacters(in: .whitespaces)),
            ])])
            appId.wrappedValue = ""
            secret.wrappedValue = ""
            busyCard = nil
            await perform(card, retryChannel)
        } catch {
            banner = error.localizedDescription
            busyCard = nil
        }
    }

    private func saveMailAndVerify() async {
        busyCard = "qqmail"
        banner = nil
        do {
            _ = try await sidecar.rpc("qqmail:save", [.object([
                "address": .string(drafts.mailAddress.trimmingCharacters(in: .whitespaces)),
                "authorizationCode": .string(drafts.mailCode.trimmingCharacters(in: .whitespaces)),
            ])])
            drafts.mailAddress = ""
            drafts.mailCode = ""
            busyCard = nil
            await perform("qqmail", "qqmail:verify")
        } catch {
            banner = error.localizedDescription
            busyCard = nil
        }
    }

    private func saveSsh() async {
        let port = Int(drafts.sshPort.trimmingCharacters(in: .whitespaces)) ?? 22
        let payload: [String: JSONValue] = [
            "name": .string(drafts.sshName.trimmingCharacters(in: .whitespaces)),
            "host": .string(drafts.sshHost.trimmingCharacters(in: .whitespaces)),
            "port": .number(Double(port)),
            "username": .string(drafts.sshUser.trimmingCharacters(in: .whitespaces)),
            "auth": .string(drafts.sshAuth),
            "secret": .string(drafts.sshSecret),
        ]
        await perform("ssh", "ssh:save", args: [.object(payload)])
        if banner == nil {
            drafts.sshName = ""
            drafts.sshHost = ""
            drafts.sshPort = "22"
            drafts.sshUser = ""
            drafts.sshSecret = ""
        }
    }

    private func labeledField(_ title: String, text: Binding<String>,
                              secure: Bool = false) -> some View {
        HStack(spacing: 8) {
            Text(title)
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: 84, alignment: .leading)
            Group {
                if secure {
                    SecureField("", text: text)
                } else {
                    TextField("", text: text)
                }
            }
            .textFieldStyle(.plain)
            .font(DesignTokens.fontCaptionPlus)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(theme.surfaceContainerHigh.opacity(0.6))
            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
            // Static neutral outline; focus never changes the border
            // (NO-UI-02: no emphasis borders on inputs).
            .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusRow)
                .stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1))
            .frame(maxWidth: 280)
            .accessibilityLabel(title)
        }
    }

    private func parseIm(_ value: JSONValue) -> ConnectionCardState {
        var state = ConnectionCardState()
        state.loaded = true
        state.status = value["status"]?.stringValue ?? "disconnected"
        state.detail = value["botName"]?.stringValue
            ?? value["appId"]?.stringValue ?? ""
        state.error = value["error"]?.stringValue
        if case .bool(let paired)? = value["paired"] { state.paired = paired }
        if case .bool(let tools)? = value["tools"] { state.tools = tools }
        state.pairingCode = value["pairing"]?["code"]?.stringValue
        return state
    }

    private func parseMail(_ value: JSONValue) -> ConnectionCardState {
        var state = ConnectionCardState()
        state.loaded = true
        state.status = value["status"]?.stringValue ?? "disconnected"
        state.detail = value["address"]?.stringValue ?? ""
        state.error = value["error"]?.stringValue
        return state
    }

    private func parseSsh(_ value: JSONValue) -> [SshServerRow] {
        guard case .array(let rows) = value else { return [] }
        return rows.compactMap { row in
            guard let id = row["id"]?.stringValue else { return nil }
            var enabled = false
            if case .bool(let flag)? = row["enabled"] { enabled = flag }
            return SshServerRow(
                id: id,
                name: row["name"]?.stringValue ?? id,
                host: row["host"]?.stringValue ?? "",
                enabled: enabled,
                checked: row["checkedAt"] != nil)
        }
    }
}
