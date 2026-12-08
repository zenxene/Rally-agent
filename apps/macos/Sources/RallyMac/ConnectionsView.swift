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
    var loaded: Bool = false
}

struct SshServerRow: Identifiable, Equatable {
    let id: String
    let name: String
    let host: String
    let enabled: Bool
    let checked: Bool
}

/// Connections page (P1): Feishu / QQ mail / SSH / QQ cards, radius 26,
/// 44pt brand tiles, status dot + text, real action buttons per state.
/// Credential entry is deliberately not a plaintext form here: the
/// expanded manage area explains where credentials are entered and
/// offers retry / pair / verify / disconnect only.
struct ConnectionsView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    @State private var feishu = ConnectionCardState()
    @State private var qqMail = ConnectionCardState()
    @State private var qqBot = ConnectionCardState()
    @State private var sshServers: [SshServerRow] = []
    @State private var sshLoaded = false
    @State private var busyCard: String?
    @State private var expandedCard: String?
    @State private var banner: String?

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
                       retryChannel: "feishu:retry", pairChannel: "feishu:pair",
                       disconnectChannel: "feishu:disconnect")
                qqMailCard
                sshCard
                imCard(id: "qqbot", title: "QQ", glyph: "Q",
                       brand: Color(hex: "#12B7F5"), state: qqBot,
                       retryChannel: "qqbot:retry", pairChannel: "qqbot:pair",
                       disconnectChannel: "qqbot:disconnect")
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task { await refreshAll() }
    }

    // MARK: Cards

    private func imCard(id: String, title: String, glyph: String, brand: Color,
                        state: ConnectionCardState, retryChannel: String,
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
                actionButton(id, state.loaded ? "重新连接" : "连接", prominent: true) {
                    await perform(id, retryChannel)
                }
            }
            if state.status != "disconnected" {
                actionButton(id, "断开") { await perform(id, disconnectChannel) }
            }
        } expanded: {
            manageNote("凭据（App ID / Secret）在原版连接页录入并存入保险库；Swift 版暂不收集明文凭据，可先用重试、配对与断开管理连接。")
            if let code = state.pairingCode {
                Text("配对码：\(code)")
                    .font(DesignTokens.fontMono)
                    .textSelection(.enabled)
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
                actionButton("qqmail", qqMail.loaded ? "验证连接" : "连接",
                             prominent: true) {
                    await perform("qqmail", "qqmail:verify")
                }
            }
            if qqMail.status != "disconnected" {
                actionButton("qqmail", "断开") {
                    await perform("qqmail", "qqmail:disconnect")
                }
            }
        } expanded: {
            manageNote("邮箱地址与授权码在原版连接页录入并存入保险库；Swift 版暂不收集明文凭据，可先验证或断开现有连接。")
        }
    }

    private var sshCard: some View {
        let enabled = sshServers.filter { $0.enabled }.count
        return cardShell(id: "ssh", title: "SSH", glyph: ">_",
                         brand: Color(hex: "#3B6C4E"),
                         status: sshLoaded ? (enabled > 0 ? "connected" : "disconnected")
                                           : "disconnected",
                         detail: sshLoaded ? "\(sshServers.count) 台服务器 · \(enabled) 台启用" : "",
                         error: nil, loaded: sshLoaded) {
            actionButton("ssh", "管理", prominent: sshServers.isEmpty) {
                toggleExpanded("ssh")
            }
        } expanded: {
            if sshServers.isEmpty {
                manageNote("还没有 SSH 服务器。服务器与凭据在原版连接页添加并存入保险库；Swift 版暂不收集明文凭据。")
            } else {
                ForEach(sshServers) { server in
                    HStack(spacing: 8) {
                        Circle()
                            .fill(server.enabled ? theme.ok : theme.outline)
                            .frame(width: 8, height: 8)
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
                            Task {
                                await perform("ssh", "ssh:update",
                                              args: [.string(server.id),
                                                     .bool(!server.enabled)])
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
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(DesignTokens.fontBodyPlus.weight(.semibold))
                    HStack(spacing: 6) {
                        Circle().fill(statusColor(status, loaded: loaded))
                            .frame(width: 8, height: 8)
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
        case "connecting", "reconnecting", "checking": return theme.warn
        case "error": return theme.error
        default: return theme.outline
        }
    }

    // MARK: Data

    private func refreshAll() async {
        banner = nil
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

    private func parseIm(_ value: JSONValue) -> ConnectionCardState {
        var state = ConnectionCardState()
        state.loaded = true
        state.status = value["status"]?.stringValue ?? "disconnected"
        state.detail = value["botName"]?.stringValue
            ?? value["appId"]?.stringValue ?? ""
        state.error = value["error"]?.stringValue
        if case .bool(let paired)? = value["paired"] { state.paired = paired }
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
