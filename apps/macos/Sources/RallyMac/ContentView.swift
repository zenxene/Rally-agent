import SwiftUI
import AppKit

/// Main interface: three-column skeleton (left nav + conversation
/// surface + capsule-tab workstation), barHeight=40 coaxial top bar,
/// panel radius 24 with seed-driven aurora ambient light (P0), MD3
/// tokens from the pre-generated preset table. The mascot is the real
/// companion artwork (MascotImage); MochiMascotSvg animation is a later
/// milestone.
struct ContentView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("rally.seedPreset") private var seedPreset = "mist"
    @AppStorage(CustomSeed.storageKey) private var customSeedHex = CustomSeed.defaultHex
    @AppStorage("rally.themeMode") private var themeMode = "system"
    @StateObject private var workStore = WorkSurfaceStore()

    @State private var ratio: CGFloat = 0.55
    @State private var rightOpen = true
    @State private var leftCollapsed = false
    @State private var dragging = false
    @State private var dragStartX: CGFloat?
    @State private var dragStartRatio: CGFloat = 0.55
    @State private var showSearch = false
    @State private var showSettings = false
    @State private var highlightedID: String?

    private var theme: RallyTheme {
        CustomSeed.resolvedTheme(presetID: seedPreset, customHex: customSeedHex,
                                 dark: colorScheme == .dark)
    }

    private var preferredScheme: ColorScheme? {
        switch themeMode {
        case "light": return .light
        case "dark": return .dark
        default: return nil
        }
    }

    var body: some View {
        // One full-width top bar occupying the window's top barHeight
        // points; ignoresSafeArea is what lets it sit in the titlebar zone
        // instead of being pushed below it (the M1.6 screenshot bug).
        VStack(spacing: 0) {
            TitleBarView(leftCollapsed: $leftCollapsed, rightOpen: $rightOpen,
                         onSearch: { showSearch = true },
                         onNewConversation: newConversation,
                         onCompact: { Task { await sidecar.compactChat() } },
                         onSettings: { showSettings = true })
            HStack(spacing: 0) {
                LeftNavView(collapsed: leftCollapsed,
                            seedPreset: $seedPreset, themeMode: $themeMode,
                            customSeedHex: $customSeedHex,
                            onNewConversation: newConversation,
                            onSearch: { showSearch = true },
                            onSettings: { showSettings = true },
                            onCurrentConversation: { highlightedID = nil })
                    .frame(width: leftCollapsed
                           ? DesignTokens.sidebarRailWidth
                           : DesignTokens.sidebarWidth)

                GeometryReader { geo in
                    HStack(spacing: 0) {
                        ChatPanelView(highlightedID: $highlightedID,
                                      onOpenOverview: {
                                          withAnimation(DesignTokens.motion(
                                              DesignTokens.springPanel,
                                              reduceMotion: reduceMotion)) {
                                              rightOpen = true
                                              workStore.showOverview()
                                          }
                                      })
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background { ChatAmbientBackground() }
                        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusPanel))
                        .shadow(color: .black.opacity(0.10), radius: 16, y: 4)

                        if rightOpen {
                            divider(totalWidth: geo.size.width)

                            WorkSurfaceView {
                                WorkstationView(onSettings: { showSettings = true })
                            }
                            .frame(width: max(330, geo.size.width * ratio - DesignTokens.dividerWidth))
                            .frame(maxHeight: .infinity)
                            .background { WorkstationAmbientBackground() }
                            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusPanel))
                            .shadow(color: .black.opacity(0.10), radius: 16, y: 4)
                            .transition(.move(edge: .trailing).combined(with: .opacity))
                        }
                    }
                    .padding(.horizontal, DesignTokens.panelInset)
                    .padding(.bottom, DesignTokens.panelInset)
                    .padding(.top, DesignTokens.panelInset)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.surfaceContainer)
        .ignoresSafeArea(.container, edges: .top)
        .animation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion), value: rightOpen)
        .animation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion), value: leftCollapsed)
        .environment(\.rallyTheme, theme)
        .environmentObject(workStore)
        .foregroundStyle(theme.onSurface)
        .preferredColorScheme(preferredScheme)
        .sheet(isPresented: $showSearch) {
            SearchSheet(highlightedID: $highlightedID)
                .environment(\.rallyTheme, theme)
                .environmentObject(sidecar)
        }
        .sheet(isPresented: $showSettings) {
            SettingsSheet(seedPreset: $seedPreset, themeMode: $themeMode,
                          customSeedHex: $customSeedHex)
                .environment(\.rallyTheme, theme)
                .environmentObject(sidecar)
        }
        .background {
            Group {
                Button("") {
                    withAnimation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion)) {
                        leftCollapsed.toggle()
                    }
                }
                .keyboardShortcut("b", modifiers: .command)
                Button("") {
                    withAnimation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion)) {
                        rightOpen.toggle()
                    }
                }
                .keyboardShortcut("b", modifiers: [.command, .option])
                Button("") { showSearch = true }
                    .keyboardShortcut("k", modifiers: .command)
                Button("") { showSettings = true }
                    .keyboardShortcut(",", modifiers: .command)
                Button("") { newConversation() }
                    .keyboardShortcut("n", modifiers: .command)
            }
            .opacity(0)
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
        }
    }

    private func newConversation() {
        highlightedID = nil
        Task { await sidecar.newConversation() }
    }

    private func divider(totalWidth: CGFloat) -> some View {
        ZStack {
            Color.clear
            Capsule()
                .fill(dragging ? theme.primary : theme.outlineVariant)
                .frame(width: 3, height: dragging ? 60 : 38)
                .animation(DesignTokens.motion(DesignTokens.springFast, reduceMotion: reduceMotion), value: dragging)
        }
        .frame(width: DesignTokens.dividerWidth)
        .frame(maxHeight: .infinity)
        .contentShape(Rectangle())
        .onHover { hovering in
            if hovering {
                NSCursor.resizeLeftRight.push()
            } else {
                NSCursor.pop()
            }
        }
        .gesture(
            DragGesture(minimumDistance: 2)
                .onChanged { value in
                    if dragStartX == nil {
                        dragStartX = value.startLocation.x
                        dragStartRatio = ratio
                        dragging = true
                    }
                    let delta = (dragStartX ?? value.location.x) - value.location.x
                    ratio = min(0.75, max(0.25, dragStartRatio + delta / max(totalWidth, 1)))
                }
                .onEnded { _ in
                    dragStartX = nil
                    dragging = false
                }
        )
        .simultaneousGesture(
            TapGesture(count: 2).onEnded {
                withAnimation(DesignTokens.motion(DesignTokens.springLayout, reduceMotion: reduceMotion)) {
                    ratio = 0.55
                }
            }
        )
    }
}


// MARK: - Title bar

/// Seed presets mirroring md3/theme.ts SEED_PRESETS.
let seedPresets: [(id: String, name: String, hex: String)] = [
    ("mist", "雾霭蓝", "#33658E"),
    ("cocoa", "暖砂可可", "#8F6249"),
    ("seafoam", "海盐青", "#0F7E7B"),
    ("iris", "鸢尾紫", "#6854A4"),
    ("orbit", "星轨靛", "#5263E0"),
    ("sage", "苔原松", "#3B6C4E"),
]

/// Single-row top bar, full window width, height DesignTokens.barHeight.
/// Traffic lights occupy the leading 78pt (synced in AppDelegate); the
/// left-nav collapse button sits immediately right of them, then search /
/// new / compact / settings; the trailing end keeps only the right-panel
/// toggle — tool entries live in the capsule tab bar (P0, as original).
struct TitleBarView: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var leftCollapsed: Bool
    @Binding var rightOpen: Bool
    var onSearch: () -> Void
    var onNewConversation: () -> Void
    var onCompact: () -> Void
    var onSettings: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            // Traffic-light zone: three 14pt buttons starting at x=12 with
            // 8pt gaps end at x=70; 78 leaves the collapse button clear.
            Color.clear.frame(width: 78, height: 1)
            RoundIconButton(systemName: "sidebar.left",
                            help: leftCollapsed ? "展开左侧栏 (⌘B)" : "折叠左侧栏 (⌘B)",
                            filled: leftCollapsed, size: 28) {
                withAnimation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion)) {
                    leftCollapsed.toggle()
                }
            }
            RoundIconButton(systemName: "magnifyingglass", help: "搜索 (⌘K)", size: 28) {
                onSearch()
            }
            RoundIconButton(systemName: "square.and.pencil", help: "新建对话 (⌘N)", size: 28) {
                onNewConversation()
            }
            RoundIconButton(systemName: "wand.and.stars", help: "整理上下文", size: 28) {
                onCompact()
            }
            RoundIconButton(systemName: "gearshape", help: "设置 (⌘,)", size: 28) {
                onSettings()
            }
            Spacer()
            RoundIconButton(systemName: "sidebar.right",
                            help: rightOpen ? "收起右侧栏 (⌥⌘B)" : "打开右侧栏 (⌥⌘B)",
                            filled: rightOpen, size: 28) {
                withAnimation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion)) { rightOpen.toggle() }
            }
        }
        .padding(.trailing, DesignTokens.space3)
        .frame(height: DesignTokens.barHeight)
        .background(theme.surfaceContainer)
    }
}

// MARK: - Left navigation

/// M1.6 left nav (240px, collapsible to a 56px icon rail with ⌘B).
/// The session list is real (sidecar `sessions:list`): the current
/// conversation is highlighted; past conversations are listed with
/// their age and message count. The runtime cannot switch back to a
/// past conversation, so tapping one explains that instead of faking
/// a switch.
struct LeftNavView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    let collapsed: Bool
    @Binding var seedPreset: String
    @Binding var themeMode: String
    @Binding var customSeedHex: String
    var onNewConversation: () -> Void
    var onSearch: () -> Void
    var onSettings: () -> Void
    var onCurrentConversation: () -> Void
    @State private var sessionNotice: String?

    private var identityName: String {
        sidecar.identityState?["name"]?.stringValue ?? "Rally"
    }

    private var workspacePath: String {
        sidecar.workspaceState?["defaultWorkspace"]?.stringValue
            ?? FileManager.default.homeDirectoryForCurrentUser.path
    }

    private var workspaceName: String {
        let name = (workspacePath as NSString).lastPathComponent
        return name.isEmpty ? "当前工作区" : name
    }

    private func openWorkspaceInFinder() {
        NSWorkspace.shared.open(URL(fileURLWithPath: workspacePath))
    }

    private var currentTitle: String {
        let first = sidecar.chatState?.messages.first { $0.role == "user" }?.text
        guard let first, !first.isEmpty else { return "当前对话" }
        return String(first.prefix(24))
    }

    var body: some View {
        VStack(spacing: 0) {
            if collapsed {
                rail
            } else {
                expanded
            }
        }
        .frame(maxHeight: .infinity)
        .background {
            ZStack {
                Rectangle().fill(.ultraThinMaterial)
                theme.surfaceContainer.opacity(0.55)
            }
        }
        .task { await sidecar.refreshSessions() }
        .onChange(of: sidecar.chatState?.messages.count) { _, _ in
            Task { await sidecar.refreshSessions() }
        }
    }

    /// Current conversation highlighted; history rows carry relative
    /// time + message count. Tapping history shows why it cannot be
    /// reopened (runtime has one live conversation) — never a dead row.
    @ViewBuilder
    private var sessionList: some View {
        if sidecar.sessions.isEmpty {
            Button(action: onCurrentConversation) {
                navRow(icon: "bubble.left", title: currentTitle, selected: true)
            }
            .buttonStyle(.plain)
            .help("回到当前对话")
            Text(sidecar.isRunning ? "暂无历史会话" : "连接后显示历史会话")
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant.opacity(0.7))
                .padding(.horizontal, DesignTokens.space3)
            Spacer()
        } else {
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(sidecar.sessions) { session in
                        sessionRow(session)
                    }
                }
            }
            .frame(maxHeight: .infinity)
        }
    }

    private func sessionRow(_ session: SessionSummary) -> some View {
        let title = session.isCurrent && session.title == "空会话"
            ? currentTitle : session.title
        return Button {
            if session.isCurrent {
                sessionNotice = nil
                onCurrentConversation()
            } else {
                sessionNotice = "「\(title)」是历史会话。运行时只有一个进行中的对话，暂不支持切换回旧会话继续聊；当前对话不受影响。"
            }
        } label: {
            HStack(alignment: .top, spacing: DesignTokens.space2) {
                Image(systemName: session.isCurrent ? "bubble.left.fill" : "clock.arrow.circlepath")
                    .font(DesignTokens.fontCaption)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(DesignTokens.fontBody)
                        .lineLimit(1)
                    Text("\(relativeTime(session.updatedAt)) · \(session.messageCount) 条消息\(session.isCurrent ? " · 当前" : "")")
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onSurfaceVariant.opacity(0.85))
                        .lineLimit(1)
                }
                Spacer()
                if session.isCurrent, sidecar.chatState?.busy ?? false {
                    Circle().fill(theme.ok).frame(width: 7, height: 7)
                        .padding(.top, 5)
                }
            }
            .foregroundStyle(session.isCurrent ? theme.onSecondaryContainer
                                               : theme.onSurfaceVariant)
            .padding(.horizontal, DesignTokens.space3)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(session.isCurrent ? theme.secondaryContainer : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(session.isCurrent ? "回到当前对话" : "历史会话暂不支持切换")
    }

    private func relativeTime(_ ms: Double) -> String {
        guard ms > 0 else { return "时间未知" }
        let seconds = Date().timeIntervalSince1970 - ms / 1000
        if seconds < 60 { return "刚刚" }
        if seconds < 3600 { return "\(Int(seconds / 60)) 分钟前" }
        if seconds < 86400 { return "\(Int(seconds / 3600)) 小时前" }
        if seconds < 86400 * 30 { return "\(Int(seconds / 86400)) 天前" }
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    private var expanded: some View {
        VStack(alignment: .leading, spacing: DesignTokens.space3) {
            // The single primary action (D8): accent-filled, wired to
            // chat:newConversation via the parent.
            Button(action: onNewConversation) {
                HStack(spacing: DesignTokens.space2) {
                    Image(systemName: "plus")
                        .font(DesignTokens.fontLabel.weight(.semibold))
                    Text("新建对话")
                        .font(DesignTokens.fontBody.weight(.medium))
                    Spacer()
                }
                .foregroundStyle(theme.onPrimary)
                .padding(.horizontal, DesignTokens.space3)
                .frame(height: 36)
                .background(theme.primary)
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
            }
            .buttonStyle(.plain)
            .help("新建对话")

            Button(action: onSearch) {
                HStack(spacing: DesignTokens.space2) {
                    Image(systemName: "magnifyingglass")
                        .font(DesignTokens.fontCaption)
                    Text("搜索会话…")
                        .font(DesignTokens.fontLabel)
                    Spacer()
                }
                .foregroundStyle(theme.onSurfaceVariant)
                .padding(.horizontal, DesignTokens.space3)
                .frame(height: 32)
                .background(theme.surfaceContainerHigh.opacity(0.7))
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
            }
            .buttonStyle(.plain)
            .help("搜索 (⌘K)")

            sectionTitle("项目")
            Button(action: openWorkspaceInFinder) {
                navRow(icon: "folder", title: workspaceName, selected: false)
            }
            .buttonStyle(.plain)
            .help("在 Finder 中打开工作区")
            sectionTitle("会话")
            sessionList
            if let sessionNotice {
                HStack(alignment: .top, spacing: 6) {
                    Text(sessionNotice)
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onWarnContainer)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        self.sessionNotice = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .bold))
                            .frame(width: 16, height: 16)
                    }
                    .buttonStyle(.plain)
                    .help("关闭提示")
                }
                .padding(DesignTokens.space2)
                .background(theme.warnContainer)
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
            }
            seedAndThemeRow
            identityRow
        }
        .padding(.horizontal, DesignTokens.space3)
        .padding(.bottom, DesignTokens.space3)
    }

    private var rail: some View {
        VStack(spacing: DesignTokens.space3) {
            RoundIconButton(systemName: "plus", help: "新建对话 (⌘N)", filled: true, size: 32) {
                onNewConversation()
            }
            RoundIconButton(systemName: "magnifyingglass", help: "搜索 (⌘K)", size: 32) {
                onSearch()
            }
            RoundIconButton(systemName: "bubble.left", help: currentTitle, size: 32) {
                onCurrentConversation()
            }
            Spacer()
            MascotImage(size: 28, showStatus: false)
            RoundIconButton(systemName: "gearshape", help: "设置 (⌘,)", size: 32) {
                onSettings()
            }
        }
        .padding(.bottom, DesignTokens.space3)
    }

    private func sectionTitle(_ title: String) -> some View {
        Text(title)
            .font(DesignTokens.fontCaption.weight(.semibold))
            .foregroundStyle(theme.onSurfaceVariant)
            .padding(.horizontal, DesignTokens.space2)
            .padding(.top, DesignTokens.space2)
    }

    private func navRow(icon: String, title: String, selected: Bool) -> some View {
        HStack(spacing: DesignTokens.space2) {
            Image(systemName: icon)
                .font(DesignTokens.fontCaption)
            Text(title)
                .font(DesignTokens.fontBody)
                .lineLimit(1)
            Spacer()
            if selected, sidecar.chatState?.busy ?? false {
                Circle().fill(theme.ok).frame(width: 7, height: 7)
            }
        }
        .foregroundStyle(selected ? theme.onSecondaryContainer : theme.onSurfaceVariant)
        .padding(.horizontal, DesignTokens.space3)
        .frame(height: 34)
        .background(selected ? theme.secondaryContainer : Color.clear)
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
    }

    /// Seed presets + light/dark switch, collected at the nav bottom (D4:
    /// no accent dots scattered across the top bar).
    private var seedAndThemeRow: some View {
        HStack(spacing: 7) {
            ForEach(seedPresets, id: \.id) { preset in
                Button {
                    seedPreset = preset.id
                } label: {
                    Circle()
                        .fill(Color(hex: preset.hex))
                        .frame(width: 14, height: 14)
                        .overlay(Circle().stroke(
                            seedPreset == preset.id ? theme.onSurface : theme.outlineVariant.opacity(0.6),
                            lineWidth: seedPreset == preset.id ? 2 : 1))
                }
                .buttonStyle(.plain)
                .help(preset.name)
            }
            Button {
                if CustomSeed.isValid(customSeedHex) {
                    seedPreset = CustomSeed.presetID
                } else {
                    onSettings()
                }
            } label: {
                Circle()
                    .fill(Color(hex: CustomSeed.isValid(customSeedHex)
                                ? customSeedHex : CustomSeed.defaultHex))
                    .frame(width: 14, height: 14)
                    .overlay(Circle().stroke(
                        seedPreset == CustomSeed.presetID
                            ? theme.onSurface : theme.outlineVariant.opacity(0.6),
                        lineWidth: seedPreset == CustomSeed.presetID ? 2 : 1))
                    .overlay(
                        Image(systemName: "plus")
                            .font(.system(size: 7, weight: .bold))
                            .foregroundStyle(.white.opacity(0.9)))
            }
            .buttonStyle(.plain)
            .help("自定义主题色（在设置中编辑 hex）")
            Spacer()
            Menu {
                modeButton("light", "浅色", "sun.max")
                modeButton("dark", "深色", "moon")
                modeButton("system", "跟随系统", "circle.lefthalf.filled")
            } label: {
                Image(systemName: themeMode == "dark" ? "moon" : themeMode == "light" ? "sun.max" : "circle.lefthalf.filled")
                    .font(DesignTokens.fontLabel)
                    .foregroundStyle(theme.onSurfaceVariant)
                    .frame(width: 28, height: 28)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("外观")
        }
        .padding(.horizontal, DesignTokens.space2)
    }

    private func modeButton(_ mode: String, _ title: String, _ icon: String) -> some View {
        Button {
            themeMode = mode
        } label: {
            Label(title, systemImage: themeMode == mode ? "checkmark" : icon)
        }
    }

    private var identityRow: some View {
        HStack(spacing: DesignTokens.space2) {
            MascotImage(size: 32, showStatus: false)
            Text(identityName)
                .font(DesignTokens.fontBody.weight(.medium))
                .lineLimit(1)
            Spacer()
            RoundIconButton(systemName: "gearshape", help: "设置 (⌘,)", size: 28) {
                onSettings()
            }
        }
        .padding(.horizontal, DesignTokens.space2)
    }
}

// MARK: - Chat panel

struct ChatPanelView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    @Binding var highlightedID: String?
    var onOpenOverview: () -> Void
    @State private var draft = ""
    @State private var attachments: [String] = []
    @State private var uploading = false
    @State private var uploadError: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var composerFocused: Bool

    private var messages: [ChatLine] { sidecar.chatState?.messages ?? [] }
    private var busy: Bool { sidecar.chatState?.busy ?? false }

    var body: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .top) {
                messageList
                header
            }
            if let notice = sidecar.chatState?.notice, !notice.isEmpty {
                Text(notice)
                    .font(DesignTokens.fontCaptionPlus)
                    .foregroundStyle(theme.onWarnContainer)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(theme.warnContainer)
                    .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
                    .padding(.top, 8)
            }
            if uploading {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在上传附件…")
                        .font(DesignTokens.fontCaptionPlus)
                        .foregroundStyle(theme.onSurfaceVariant)
                }
                .padding(.top, 8)
            }
            if let uploadError {
                Text(uploadError)
                    .font(DesignTokens.fontCaptionPlus)
                    .foregroundStyle(theme.onErrorContainer)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(theme.errorContainer)
                    .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
                    .padding(.top, 8)
            }
            composer
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 16)
        }
    }

    // Frosted header: PresenceCapsule only. New/search/settings live in
    // the top bar; duplicating them here was removed per real-Mac review.
    private var header: some View {
        HStack {
            Spacer()
            PresenceCapsuleView { onOpenOverview() }
            Spacer()
        }
        .padding(.horizontal, 16)
        .frame(height: 48)
        .background {
            ZStack {
                Rectangle().fill(.ultraThinMaterial)
                LinearGradient(
                    colors: [theme.surface, theme.surface.opacity(0)],
                    startPoint: .top, endPoint: .bottom)
            }
            .mask(
                LinearGradient(
                    stops: [
                        .init(color: .black, location: 0),
                        .init(color: .black, location: 0.55),
                        .init(color: .clear, location: 1),
                    ],
                    startPoint: .top, endPoint: .bottom)
            )
        }
    }

    private var messageList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 16) {
                    Color.clear.frame(height: 56)
                    if messages.isEmpty {
                        welcome
                    }
                    ForEach(messages) { message in
                        MessageView(message: message,
                                    highlighted: message.id == highlightedID)
                            .id(message.id)
                    }
                    Color.clear.frame(height: 8)
                }
                .frame(maxWidth: DesignTokens.contentMaxWidth)
                .padding(.horizontal, 24)
                .frame(maxWidth: .infinity)
            }
            .onChange(of: messages.count) { _, _ in
                scrollToBottom(proxy)
            }
            .onChange(of: messages.last?.text) { _, _ in
                scrollToBottom(proxy)
            }
            .onChange(of: highlightedID) { _, newValue in
                if let newValue {
                    withAnimation(.easeOut(duration: 0.3)) {
                        proxy.scrollTo(newValue, anchor: .center)
                    }
                } else {
                    scrollToBottom(proxy)
                }
            }
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        guard let last = messages.last else { return }
        withAnimation(.easeOut(duration: 0.25)) {
            proxy.scrollTo(last.id, anchor: .bottom)
        }
    }

    private var welcome: some View {
        VStack(spacing: 0) {
            MascotImage(size: 128, activity: sidecar.chatState?.header.activity)
            Text("今天要一起推进什么？")
                .font(DesignTokens.fontTitle)
                .padding(.top, 20)
            Text("我会规划、拆解，并把工作派发到工位上并行完成。你可以随时在右侧查看每个任务的进展。")
                .font(DesignTokens.fontBody)
                .foregroundStyle(theme.onSurfaceVariant)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)
                .padding(.top, 8)
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 10),
                                GridItem(.flexible(), spacing: 10)], spacing: 10) {
                ForEach(suggestions, id: \.self) { suggestion in
                    SuggestionCard(text: suggestion) { draft = suggestion }
                }
            }
            .frame(maxWidth: 460)
            .padding(.top, 24)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 48)
    }

    private let suggestions = [
        "梳理这个仓库的结构", "帮我规划今天的任务",
        "检查最近的改动", "写一份周报草稿",
    ]

    private var recentTasks: [TaskSummary] {
        Array((sidecar.taskBoard?.tasks ?? [])
            .sorted { $0.updatedAt > $1.updatedAt }.prefix(8))
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !attachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(attachments, id: \.self) { path in
                            attachmentChip(path)
                        }
                    }
                }
            }
            HStack(alignment: .bottom, spacing: 6) {
                IconButtonView(systemName: "paperclip", help: "添加附件") {
                    pickAttachments()
                }
                mentionMenu
                IconButtonView(systemName: "text.quote", help: "引用上一条回复",
                               enabled: messages.contains { $0.role == "assistant" }) {
                    quoteLastReply()
                }
                TextField("给 \(sidecar.identityState?["name"]?.stringValue ?? "Rally") 发消息…", text: $draft, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(DesignTokens.fontBodyPlus)
                    .lineLimit(1...6)
                    .focused($composerFocused)
                    .padding(.vertical, 7)
                sendButton
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: DesignTokens.contentMaxWidth)
        .background(theme.surfaceContainerHigh.opacity(0.94))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusComposer))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusComposer)
                .stroke(composerFocused ? theme.primary.opacity(0.55)
                                        : theme.outlineVariant.opacity(0.6),
                        lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 14, y: 4)
        .frame(maxWidth: .infinity)
        .animation(DesignTokens.motion(DesignTokens.springLayout,
                                       reduceMotion: reduceMotion),
                   value: attachments)
        .onAppear { composerFocused = true }
    }

    /// @ task reference: inserts "@taskId " into the draft, matching the
    /// original composer mention behaviour.
    private var mentionMenu: some View {
        Menu {
            if recentTasks.isEmpty {
                Text("暂无可引用的任务")
            } else {
                Section("引用任务") {
                    ForEach(recentTasks) { task in
                        Button {
                            draft += (draft.isEmpty || draft.hasSuffix(" ") ? "" : " ")
                                + "@\(task.id) "
                            composerFocused = true
                        } label: {
                            Label("\(task.title)（@\(task.id)）",
                                  systemImage: "checklist")
                        }
                    }
                }
            }
        } label: {
            Image(systemName: "at")
                .font(DesignTokens.fontBody)
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: 30, height: 30)
                .contentShape(Circle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("引用任务")
    }

    private func attachmentChip(_ path: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "doc")
                .font(DesignTokens.fontMicro)
            Text((path as NSString).lastPathComponent)
                .font(DesignTokens.fontCaption)
                .lineLimit(1)
                .frame(maxWidth: 160)
            Button {
                attachments.removeAll { $0 == path }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .frame(width: 16, height: 16)
                    .background(theme.onSurfaceVariant.opacity(0.14))
                    .clipShape(Circle())
            }
            .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
            .help("移除附件")
        }
        .foregroundStyle(theme.onSecondaryContainer)
        .padding(.leading, 10)
        .padding(.trailing, 5)
        .padding(.vertical, 4)
        .background(theme.secondaryContainer)
        .clipShape(Capsule())
        .help(path)
    }

    /// Send morph: idle circle → sendable rounded-13 primary → stop.
    private var sendButton: some View {
        Button {
            if busy {
                Task { await sidecar.stopChat() }
            } else {
                sendDraft()
            }
        } label: {
            Image(systemName: busy ? "stop.fill" : "arrow.up")
                .font(DesignTokens.fontBody.weight(.semibold))
                .foregroundStyle(busy ? theme.onError
                                 : canSend && !uploading ? theme.onPrimary
                                           : theme.onSurfaceVariant.opacity(0.6))
                .frame(width: canSend && !busy ? 40 : 34, height: 34)
                .background(busy ? theme.error
                            : canSend && !uploading ? theme.primary
                                      : theme.surfaceContainerHighest)
                .clipShape(RoundedRectangle(
                    cornerRadius: canSend && !busy ? 13 : 17))
        }
        .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
        .disabled(!busy && (!canSend || uploading))
        .keyboardShortcut(.return, modifiers: .command)
        .help(busy ? "停止生成" : uploading ? "附件上传中…" : "发送（⌘↩）")
        .animation(DesignTokens.motion(DesignTokens.springFast,
                                       reduceMotion: reduceMotion),
                   value: canSend)
        .animation(DesignTokens.motion(DesignTokens.springFast,
                                       reduceMotion: reduceMotion),
                   value: busy)
    }

    private func pickAttachments() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.prompt = "添加"
        if panel.runModal() == .OK {
            // Runtime cap: MESSAGE_MAX_RESOURCES (10) per message.
            for url in panel.urls where !attachments.contains(url.path) {
                if attachments.count >= 10 { break }
                attachments.append(url.path)
            }
            composerFocused = true
        }
    }

    private func quoteLastReply() {
        guard let last = messages.last(where: { $0.role == "assistant" }) else { return }
        let quoted = last.text
            .components(separatedBy: "\n")
            .map { "> " + $0 }
            .joined(separator: "\n")
        draft = draft.isEmpty ? quoted + "\n\n" : draft + "\n" + quoted + "\n\n"
        composerFocused = true
    }

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !attachments.isEmpty
    }

    private func sendDraft() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend, !uploading else { return }
        let paths = attachments
        if paths.isEmpty {
            draft = ""
            Task { await sidecar.send(text) }
            return
        }
        // Attachments upload first (resources:begin/append/complete);
        // chat:send then carries the resource IDs. The draft and chips
        // stay put until the send succeeds, so a failed upload loses
        // nothing and can simply be retried.
        uploading = true
        uploadError = nil
        Task {
            do {
                var resourceIDs: [String] = []
                for path in paths {
                    resourceIDs.append(try await sidecar.uploadAttachment(path: path))
                }
                if await sidecar.send(text, attachments: resourceIDs) {
                    draft = ""
                    attachments = []
                } else {
                    uploadError = "附件已上传，但发送失败：\(sidecar.lastError ?? "未知错误")。草稿已保留，可重试。"
                }
            } catch {
                uploadError = "附件上传失败：\(error.localizedDescription)。草稿已保留，可重试。"
            }
            uploading = false
        }
    }
}

struct SuggestionCard: View {
    @Environment(\.rallyTheme) private var theme
    let text: String
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Text(text)
                .font(DesignTokens.fontLabel)
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(hovering ? theme.surfaceContainerHigh : theme.surfaceContainerLow)
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
                .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusInner)
                    .stroke(theme.outlineVariant.opacity(0.4), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

// MARK: - Messages

struct MessageView: View {
    @Environment(\.rallyTheme) private var theme
    let message: ChatLine
    var highlighted: Bool = false

    var body: some View {
        content
            .padding(highlighted ? 6 : 0)
            .background(highlighted ? theme.secondaryContainer.opacity(0.55) : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
    }

    @ViewBuilder
    private var content: some View {
        switch message.role {
        case "user":
            HStack {
                Spacer(minLength: 80)
                Text(message.text)
                    .font(DesignTokens.fontBody)
                    .lineSpacing(5)
                    .foregroundStyle(theme.onPrimaryContainer)
                    .textSelection(.enabled)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(theme.primaryContainer)
                    .clipShape(UnevenRoundedRectangle(
                        topLeadingRadius: 24, bottomLeadingRadius: 24,
                        bottomTrailingRadius: 6, topTrailingRadius: 24))
            }
        case "system":
            Text(message.text)
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant.opacity(0.8))
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        default:
            HStack(alignment: .top, spacing: 10) {
                MascotImage(size: 28, showStatus: false)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 8) {
                    MarkdownText(text: message.text)
                    if message.streaming {
                        ProgressView()
                            .controlSize(.small)
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(theme.surfaceContainerLow)
                .clipShape(UnevenRoundedRectangle(
                    topLeadingRadius: 6, bottomLeadingRadius: 22,
                    bottomTrailingRadius: 22, topTrailingRadius: 22))
            }
        }
    }
}

/// Minimal markdown: fenced code blocks, ATX headings, bullet lines, and
/// inline formatting via AttributedString. Rich rendering (tables, math,
/// tool steps) lands with the conversation milestone.
struct MarkdownText: View {
    @Environment(\.rallyTheme) private var theme
    let text: String

    private enum Block {
        case paragraph(String)
        case heading(Int, String)
        case code(String)
        case bullet(String)
    }

    private var blocks: [Block] {
        var result: [Block] = []
        var codeLines: [String] = []
        var inCode = false
        for line in text.components(separatedBy: "\n") {
            if line.hasPrefix("```") {
                if inCode {
                    result.append(.code(codeLines.joined(separator: "\n")))
                    codeLines = []
                }
                inCode = !inCode
                continue
            }
            if inCode {
                codeLines.append(line)
                continue
            }
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { continue }
            if trimmed.hasPrefix("### ") {
                result.append(.heading(3, String(trimmed.dropFirst(4))))
            } else if trimmed.hasPrefix("## ") {
                result.append(.heading(2, String(trimmed.dropFirst(3))))
            } else if trimmed.hasPrefix("# ") {
                result.append(.heading(1, String(trimmed.dropFirst(2))))
            } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                result.append(.bullet(String(trimmed.dropFirst(2))))
            } else {
                result.append(.paragraph(trimmed))
            }
        }
        if inCode, !codeLines.isEmpty {
            result.append(.code(codeLines.joined(separator: "\n")))
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .paragraph(let s):
                    Text(inline(s))
                        .font(DesignTokens.fontBody)
                        .lineSpacing(5)
                        .textSelection(.enabled)
                case .heading(let level, let s):
                    Text(inline(s))
                        .font(level == 1 ? DesignTokens.fontTitle : DesignTokens.fontBodyPlus.weight(.semibold))
                        .padding(.top, 4)
                case .bullet(let s):
                    HStack(alignment: .top, spacing: 8) {
                        Circle()
                            .fill(theme.onSurfaceVariant)
                            .frame(width: 5, height: 5)
                            .padding(.top, 7)
                        Text(inline(s))
                            .font(DesignTokens.fontBody)
                            .lineSpacing(5)
                            .textSelection(.enabled)
                    }
                case .code(let s):
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(s)
                            .font(DesignTokens.fontMono)
                            .textSelection(.enabled)
                            .padding(12)
                    }
                    .background(theme.surfaceContainer)
                    .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
                }
            }
        }
    }

    private func inline(_ s: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: s, options: options)) ?? AttributedString(s)
    }
}

// MARK: - Presence capsule

struct PresenceCapsuleView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    var onTap: () -> Void

    private var statusText: String {
        if let activity = sidecar.chatState?.header.activity,
           let label = activityLabels[activity] {
            return label
        }
        let tasks = sidecar.taskBoard?.tasks ?? []
        let running = tasks.filter {
            ["running", "working", "executing"].contains($0.status)
        }.count
        if running > 0 { return "工位 \(running) 项执行中" }
        let pending = tasks.filter { $0.needsApproval }.count
        if pending > 0 { return "\(pending) 项待你确认" }
        return sidecar.isRunning ? "待命" : "未连接"
    }

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 8) {
                MascotImage(size: 26, activity: sidecar.chatState?.header.activity,
                            showStatus: false)
                Text(statusText)
                    .font(DesignTokens.fontLabel.weight(.medium))
                    .foregroundStyle(theme.onSurface)
                Circle()
                    .fill(sidecar.isRunning ? theme.ok : theme.error)
                    .frame(width: 7, height: 7)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.surfaceContainerHigh.opacity(0.92))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.45), lineWidth: 1))
            .shadow(color: .black.opacity(0.10), radius: 6, y: 2)
        }
        .buttonStyle(.plain)
        .help("打开工位")
    }
}

// MARK: - Workstation

struct WorkstationView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @EnvironmentObject private var workStore: WorkSurfaceStore
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var onSettings: () -> Void
    @State private var newestFirst = true
    @State private var filter = "all"

    private var tasks: [TaskSummary] { sidecar.taskBoard?.tasks ?? [] }

    /// Original six filters, real counts. Mapping per task.ts statuses:
    /// attention = failed/blocked/interrupted/needs_answer/needs_gate/
    /// pending_approval or a pending approval object; scheduled needs a
    /// schedule field TaskSummary does not carry yet, so it counts 0
    /// until Models gains one (schedules live on their own channel).
    private let filters: [(id: String, title: String)] = [
        ("all", "全部"), ("scheduled", "定时"), ("running", "进行中"),
        ("queued", "排队"), ("attention", "需处理"), ("done", "已完成"),
    ]

    private func matches(_ task: TaskSummary, _ id: String) -> Bool {
        switch id {
        case "scheduled":
            return false
        case "running":
            return ["running", "working", "executing"].contains(task.status)
        case "queued":
            return ["queued", "pending"].contains(task.status)
        case "attention":
            return task.needsApproval
                || ["failed", "blocked", "interrupted", "needs_answer",
                    "needs_gate", "pending_approval"].contains(task.status)
        case "done":
            return ["completed", "done", "succeeded"].contains(task.status)
        default:
            return true
        }
    }

    private var visibleTasks: [TaskSummary] {
        tasks.filter { matches($0, filter) }
            .sorted { newestFirst ? $0.createdAt > $1.createdAt : $0.createdAt < $1.createdAt }
    }

    var body: some View {
        ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    businessCard
                    HStack(spacing: 8) {
                        Text("任务")
                            .font(DesignTokens.fontTitle)
                        Text("\(tasks.count)")
                            .font(DesignTokens.fontCaption.weight(.semibold))
                            .foregroundStyle(theme.onSecondaryContainer)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 2)
                            .background(theme.secondaryContainer)
                            .clipShape(Capsule())
                        Spacer()
                        Picker("", selection: $newestFirst) {
                            Text("最新").tag(true)
                            Text("最早").tag(false)
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .frame(width: 128)
                    }
                    .padding(.top, 8)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(filters, id: \.id) { item in
                                filterChip(item.id, item.title)
                            }
                        }
                        .padding(.vertical, 2)
                    }

                    if visibleTasks.isEmpty {
                        VStack(spacing: DesignTokens.space3) {
                            MascotImage(size: 64, activity: sidecar.chatState?.header.activity)
                            Text(tasks.isEmpty ? "还没有任务" : "没有符合条件的任务")
                                .font(DesignTokens.fontBody)
                                .foregroundStyle(theme.onSurfaceVariant)
                            if tasks.isEmpty {
                                Text("派发的任务会出现在这里")
                                    .font(DesignTokens.fontCaption)
                                    .foregroundStyle(theme.onSurfaceVariant.opacity(0.75))
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 40)
                    } else {
                        VStack(spacing: 10) {
                            ForEach(visibleTasks) { task in
                                Button {
                                    withAnimation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion)) {
                                        workStore.openTask(task)
                                    }
                                } label: {
                                    TaskCardView(task: task)
                                }
                                .buttonStyle(.plain)
                                .help("在工作面打开任务详情")
                            }
                        }
                    }
                }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            .padding(.bottom, 20)
        }
    }

    /// Identity card, original form: centred 128 mascot + 36 name on
    /// the aurora stage, glass edit button bottom-trailing. The
    /// overview is a companion surface, not an info bar (P0 rollback
    /// of the M1.6 compact row).
    private var businessCard: some View {
        VStack(spacing: 6) {
            MascotImage(size: 128, activity: sidecar.chatState?.header.activity)
            Text(sidecar.identityState?["name"]?.stringValue ?? "Rally")
                .font(DesignTokens.fontIdentityLarge)
            Text(identityStatus)
                .font(DesignTokens.fontCaptionPlus)
                .foregroundStyle(theme.onSurfaceVariant)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 18)
        .overlay(alignment: .bottomTrailing) {
            Button(action: onSettings) {
                Image(systemName: "pencil")
                    .font(DesignTokens.fontCaption.weight(.medium))
                    .foregroundStyle(theme.onSurfaceVariant)
                    .frame(width: 32, height: 32)
                    .background(.ultraThinMaterial)
                    .clipShape(Circle())
                    .overlay(Circle().stroke(theme.outlineVariant.opacity(0.5),
                                             lineWidth: 1))
                    .shadow(color: .black.opacity(0.10), radius: 6, y: 2)
            }
            .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
            .help("编辑身份")
        }
    }

    private var identityStatus: String {
        let running = tasks.filter {
            ["running", "working", "executing"].contains($0.status)
        }.count
        let pending = tasks.filter { $0.needsApproval }.count
        if pending > 0 { return "\(pending) 项待你确认" }
        if running > 0 { return "\(running) 项任务执行中" }
        return sidecar.isRunning ? "待命" : "未连接"
    }

    private func filterChip(_ id: String, _ title: String) -> some View {
        let count = tasks.filter { matches($0, id) }.count
        let selected = filter == id
        return Button {
            withAnimation(DesignTokens.motion(DesignTokens.springFast,
                                              reduceMotion: reduceMotion)) {
                filter = id
            }
        } label: {
            HStack(spacing: 5) {
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 10, weight: .bold))
                }
                Text(title)
                    .font(DesignTokens.fontCaptionPlus)
                Text("\(count)")
                    .font(DesignTokens.fontMicro.weight(.semibold))
                    .opacity(0.75)
            }
            .foregroundStyle(selected ? theme.onSecondaryContainer : theme.onSurfaceVariant)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(selected ? theme.secondaryContainer : theme.surfaceContainerHigh.opacity(0.8))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.4), lineWidth: 1))
        }
        .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
    }
}

struct TaskCardView: View {
    @Environment(\.rallyTheme) private var theme
    let task: TaskSummary

    private var statusColor: Color {
        switch task.status {
        case "running", "working", "executing": return theme.primary
        case "done", "completed", "succeeded": return theme.ok
        case "failed", "error": return theme.error
        case "waiting", "pending", "approval": return theme.warn
        default: return theme.outline
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            CritterView(seed: task.id, size: 48)
                .overlay(alignment: .bottomTrailing) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 12, height: 12)
                        .overlay(Circle().stroke(theme.surface, lineWidth: 2))
                }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text(task.title)
                        .font(DesignTokens.fontBodyPlus.weight(.medium))
                        .lineLimit(1)
                    Spacer()
                    Text(task.statusText)
                        .font(DesignTokens.fontMicro.weight(.medium))
                        .foregroundStyle(theme.onSecondaryContainer)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(theme.secondaryContainer)
                        .clipShape(Capsule())
                    if task.needsApproval {
                        Text("待确认")
                            .font(DesignTokens.fontMicro.weight(.semibold))
                            .foregroundStyle(theme.onWarnContainer)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(theme.warnContainer)
                            .clipShape(Capsule())
                    }
                }
                if let note = task.note, !note.isEmpty {
                    Text(note)
                        .font(DesignTokens.fontCaptionPlus)
                        .foregroundStyle(theme.onSurfaceVariant)
                        .lineLimit(2)
                }
                HStack(spacing: 8) {
                    Text(task.id.uppercased())
                        .font(DesignTokens.fontMonoMicro)
                        .foregroundStyle(theme.onSurfaceVariant.opacity(0.75))
                    Text(task.cwd)
                        .font(DesignTokens.fontMicro)
                        .foregroundStyle(theme.onSurfaceVariant.opacity(0.75))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
        }
        .padding(14)
        .background(theme.surfaceContainerLowest.opacity(0.92))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusCard)
                .stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1)
        )
    }
}

// MARK: - Critters

/// Per-task critter: deterministic hue from the task id, as in the
/// original workstation cards.
struct CritterView: View {
    let seed: String
    let size: CGFloat

    private var hue: Double {
        var hash = 5381
        for scalar in seed.unicodeScalars {
            hash = ((hash &<< 5) &+ hash) &+ Int(scalar.value)
        }
        return Double(abs(hash % 360)) / 360
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.38)
                .fill(Color(hue: hue, saturation: 0.42, brightness: 0.88))
                .frame(width: size, height: size)
            Circle()
                .fill(Color.white.opacity(0.9))
                .frame(width: size * 0.2, height: size * 0.2)
                .offset(x: -size * 0.16, y: -size * 0.06)
            Circle()
                .fill(Color.white.opacity(0.9))
                .frame(width: size * 0.2, height: size * 0.2)
                .offset(x: size * 0.16, y: -size * 0.06)
            Circle()
                .fill(Color.black.opacity(0.75))
                .frame(width: size * 0.09, height: size * 0.09)
                .offset(x: -size * 0.16, y: -size * 0.05)
            Circle()
                .fill(Color.black.opacity(0.75))
                .frame(width: size * 0.09, height: size * 0.09)
                .offset(x: size * 0.16, y: -size * 0.05)
            Capsule()
                .fill(Color.black.opacity(0.55))
                .frame(width: size * 0.22, height: max(2, size * 0.05))
                .offset(y: size * 0.18)
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Buttons

struct RoundIconButton: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let systemName: String
    var help: String = ""
    var filled: Bool = false
    var size: CGFloat = 34
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(DesignTokens.fontBody.weight(.medium))
                .foregroundStyle(filled ? theme.onSecondaryContainer : theme.onSurfaceVariant)
                .frame(width: size, height: size)
                .background(
                    filled
                        ? theme.secondaryContainer
                        : theme.surfaceContainerHigh.opacity(hovering ? 1 : 0.92)
                )
                .clipShape(Circle())
                .overlay(Circle().stroke(theme.outlineVariant.opacity(0.45), lineWidth: 1))
                .shadow(color: .black.opacity(0.10), radius: 4, y: 1)
        }
        .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
        .onHover { hovering = $0 }
        .help(help)
    }
}

struct IconButtonView: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let systemName: String
    var help: String = ""
    var enabled: Bool = true
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(DesignTokens.fontBody)
                .foregroundStyle(theme.onSurfaceVariant.opacity(enabled ? 1 : 0.35))
                .frame(width: 30, height: 30)
                .background(theme.surfaceContainerHighest.opacity(hovering && enabled ? 1 : 0))
                .clipShape(Circle())
        }
        .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
        .disabled(!enabled)
        .onHover { hovering = $0 }
        .help(help)
    }
}
