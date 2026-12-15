import SwiftUI
import AppKit

private struct ContentLayoutState {
    var ratio: CGFloat = 0.55
    var rightOpen = true
    var leftCollapsed = false
    var dragging = false
    var dragStartX: CGFloat?
    var dragStartRatio: CGFloat = 0.55
}

private struct ContentPresentationState {
    var showSearch = false
    var showSettings = false
    var highlightedID: String?
}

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

    @State private var layout = ContentLayoutState()
    @State private var presentation = ContentPresentationState()

    private var ratio: CGFloat {
        get { layout.ratio }
        nonmutating set { layout.ratio = newValue }
    }
    private var rightOpen: Bool {
        get { layout.rightOpen }
        nonmutating set { layout.rightOpen = newValue }
    }
    private var leftCollapsed: Bool {
        get { layout.leftCollapsed }
        nonmutating set { layout.leftCollapsed = newValue }
    }
    private var dragging: Bool {
        get { layout.dragging }
        nonmutating set { layout.dragging = newValue }
    }
    private var dragStartX: CGFloat? {
        get { layout.dragStartX }
        nonmutating set { layout.dragStartX = newValue }
    }
    private var dragStartRatio: CGFloat {
        get { layout.dragStartRatio }
        nonmutating set { layout.dragStartRatio = newValue }
    }
    private var showSearch: Bool {
        get { presentation.showSearch }
        nonmutating set { presentation.showSearch = newValue }
    }
    private var showSettings: Bool {
        get { presentation.showSettings }
        nonmutating set { presentation.showSettings = newValue }
    }
    private var highlightedID: String? {
        get { presentation.highlightedID }
        nonmutating set { presentation.highlightedID = newValue }
    }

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
            TitleBarView(leftCollapsed: $layout.leftCollapsed,
                         rightOpen: $layout.rightOpen)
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
                        ChatPanelView(highlightedID: $presentation.highlightedID,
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
                        .background {
                            // Shadow on a static shape behind the panel. With
                            // .shadow on the panel itself the compositor
                            // re-rendered the whole card every fast scrolled
                            // frame: measured 44 dropped frames out of 240 at
                            // 60px/tick, versus 0-3 with the shadow behind.
                            RoundedRectangle(cornerRadius: DesignTokens.radiusPanel)
                                .fill(theme.surface)
                                .shadow(color: .black.opacity(0.10), radius: 16, y: 4)
                        }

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
                    // Same 4pt gap on all four sides: the cards read as one
                    // inset group instead of touching the window top while
                    // sitting 4pt off the other three edges.
                    // Original spacing: the cards keep the same 4pt inset on
                    // all four sides, below the top bar row.
                    .padding(.horizontal, DesignTokens.panelInset)
                    .padding(.top, DesignTokens.panelInset)
                    .padding(.bottom, DesignTokens.panelInset)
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
        .sheet(isPresented: $presentation.showSearch) {
            SearchSheet(highlightedID: $presentation.highlightedID)
                .environment(\.rallyTheme, theme)
                .environmentObject(sidecar)
        }
        .sheet(isPresented: $presentation.showSettings) {
            SettingsSheet(seedPreset: $seedPreset, themeMode: $themeMode,
                          customSeedHex: $customSeedHex)
                .environment(\.rallyTheme, theme)
                .environmentObject(sidecar)
        }
        .onReceive(NotificationCenter.default.publisher(for: .rallyToggleSidebar)) { _ in
            withAnimation(DesignTokens.motion(DesignTokens.springPanel,
                                              reduceMotion: reduceMotion)) {
                leftCollapsed.toggle()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .rallyToggleRightPanel)) { _ in
            withAnimation(DesignTokens.motion(DesignTokens.springPanel,
                                              reduceMotion: reduceMotion)) {
                rightOpen.toggle()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .rallyOpenSearch)) { _ in
            showSearch = true
        }
        .overlay(alignment: .top) {
            if let error = sidecar.lastError {
                StatusBanner(message: error,
                             canRetry: !sidecar.isRunning,
                             onRetry: { sidecar.retry() },
                             onClose: { sidecar.clearLastError() })
                    .padding(.top, DesignTokens.barHeight + 8)
                    .padding(.horizontal, 20)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.18), value: sidecar.lastError)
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
/// left-nav collapse button sits immediately right of them, then the model
/// picker; the trailing end keeps only the right-panel toggle. New chat
/// lives in the left nav and File menu, compact in the 对话 menu, search in
/// the chat card and 视图 menu — the top bar no longer duplicates them.
struct TitleBarView: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @EnvironmentObject private var sidecar: SidecarManager
    @Binding var leftCollapsed: Bool
    @Binding var rightOpen: Bool
    @State private var isFullScreen = false
    @State private var modelPickerOpen = false
    @State private var modelQuery = ""

    var body: some View {
        HStack(spacing: 6) {
            // Traffic-light zone: three 14pt buttons starting at x=12 with
            // 8pt gaps end at x=70; 78 leaves the collapse button clear.
            // Full screen hides them, so only a small edge inset remains.
            Color.clear.frame(width: isFullScreen
                              ? WindowMetrics.trafficLightReserveFullScreen
                              : WindowMetrics.trafficLightReserve,
                              height: 1)
            RoundIconButton(systemName: "sidebar.left",
                            help: leftCollapsed ? "展开左侧栏 (⌘B)" : "折叠左侧栏 (⌘B)",
                            filled: leftCollapsed, size: 28) {
                withAnimation(DesignTokens.motion(DesignTokens.springPanel, reduceMotion: reduceMotion)) {
                    leftCollapsed.toggle()
                }
            }
            modelPickerButton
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
        .onAppear { rebuildModelGroups() }
        .onChange(of: sidecar.modelsState) { _, _ in rebuildModelGroups() }
        .onReceive(NotificationCenter.default.publisher(for: .rallyFullScreenChanged)) { note in
            isFullScreen = note.object as? Bool ?? false
        }
    }

    /// Provider-grouped picker content. Rebuilt only when models:state
    /// changes; computing it inside body ran a 1.7k-model grouping pass on
    /// every streamed token, which is one of the window-freeze sources.
    private struct ModelGroup: Identifiable {
        let name: String
        let models: [ModelSummary]
        var id: String { name }
    }

    @State private var modelGroups: [ModelGroup] = []

    private func rebuildModelGroups() {
        let models = sidecar.modelsState?.available ?? []
        var order: [String] = []
        var buckets: [String: [ModelSummary]] = [:]
        for model in models {
            if buckets[model.providerName] == nil {
                order.append(model.providerName)
                buckets[model.providerName] = []
            }
            buckets[model.providerName]?.append(model)
        }
        modelGroups = order.map { ModelGroup(name: $0, models: buckets[$0] ?? []) }
    }

    private var filteredModelGroups: [ModelGroup] {
        let query = modelQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return modelGroups }
        return modelGroups.compactMap { group in
            let models = group.models.filter {
                $0.name.localizedCaseInsensitiveContains(query)
                    || $0.id.localizedCaseInsensitiveContains(query)
                    || $0.provider.localizedCaseInsensitiveContains(query)
            }
            return models.isEmpty ? nil : ModelGroup(name: group.name, models: models)
        }
    }

    /// Model picker: the top bar's one high-frequency control. A popover
    /// with a search field replaces the 1.7k-item Menu; the active choice
    /// uses a filled row instead of a checkmark (NO-UI: no menu ticks).
    private var modelPickerButton: some View {
        let active = sidecar.modelsState?.active
        let current = sidecar.modelsState?.available.first {
            $0.provider == active?.provider && $0.id == active?.model
        }?.name ?? active?.model ?? sidecar.chatState?.model ?? "模型"
        return Button {
            modelPickerOpen.toggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "cpu")
                    .font(DesignTokens.fontCaption)
                Text(current)
                    .font(DesignTokens.fontLabel.weight(.medium))
                    .lineLimit(1)
                    .frame(maxWidth: 150, alignment: .leading)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8, weight: .bold))
            }
            .foregroundStyle(theme.onSurfaceVariant)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(theme.surfaceContainerHigh.opacity(0.92))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.45), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help("切换模型")
        .accessibilityLabel("当前模型 \(current)，打开模型选择")
        .popover(isPresented: $modelPickerOpen, arrowEdge: .bottom) {
            modelPicker
        }
    }

    private var modelPicker: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("搜索模型或提供商", text: $modelQuery)
                .textFieldStyle(.plain)
                .font(DesignTokens.fontCaptionPlus)
                .padding(.horizontal, 9)
                .padding(.vertical, 7)
                .background(theme.surfaceContainerHigh.opacity(0.7))
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
                .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusRow)
                    .stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1))
                .focusEffectDisabled()
                .accessibilityLabel("搜索模型")

            if filteredModelGroups.isEmpty {
                Text(modelGroups.isEmpty ? "连接后显示可用模型" : "没有匹配的模型")
                    .font(DesignTokens.fontCaption)
                    .foregroundStyle(theme.onSurfaceVariant)
                    .frame(maxWidth: .infinity, minHeight: 80)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(filteredModelGroups) { group in
                            Text(group.name)
                                .font(DesignTokens.fontMicro.weight(.semibold))
                                .foregroundStyle(theme.onSurfaceVariant)
                                .padding(.horizontal, 8)
                                .padding(.top, 6)
                            ForEach(group.models) { model in
                                modelRow(model, active: sidecar.modelsState?.active)
                            }
                        }
                    }
                }
                .frame(width: 340, height: 360)
            }
        }
        .padding(12)
        .frame(width: 364)
    }

    private func modelRow(_ model: ModelSummary,
                          active: ModelSelection?) -> some View {
        let selected = model.provider == active?.provider && model.id == active?.model
        return Button {
            modelPickerOpen = false
            modelQuery = ""
            Task {
                _ = await sidecar.selectModel(provider: model.provider,
                                              model: model.id,
                                              thinkingLevel: active?.thinkingLevel)
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: selected ? "circle.inset.filled" : "circle")
                    .font(.system(size: 9))
                    .foregroundStyle(selected ? theme.primary : theme.outline)
                Text(model.name)
                    .font(DesignTokens.fontCaptionPlus)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if selected {
                    Text("当前")
                        .font(DesignTokens.fontMicro)
                        .foregroundStyle(theme.onSecondaryContainer)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(theme.secondaryContainer)
                        .clipShape(Capsule())
                }
            }
            .foregroundStyle(theme.onSurface)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(selected ? theme.secondaryContainer.opacity(0.7) : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(model.id)
    }
}

// MARK: - Left navigation

/// M1.6 left nav (240px, collapsible to a 56px icon rail with ⌘B).
/// The session list is real (sidecar `sessions:list`): the current
/// conversation is highlighted; past conversations are listed with
/// their age and message count. The runtime cannot switch back to a
/// past conversation, so those rows are rendered read-only instead of
/// pretending to be clickable.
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
        if session.isCurrent {
            return AnyView(
                Button {
                    onCurrentConversation()
                } label: {
                    sessionRowContent(session, title: title)
                }
                .buttonStyle(.plain)
                .help("回到当前对话")
            )
        }
        // The runtime has one live conversation and no switch/transcript
        // channel. A disabled read-only row is honest; a button that only
        // explains why it cannot work is a fake entry.
        return AnyView(
            sessionRowContent(session, title: title, readOnly: true)
                .help("历史会话只读；运行时暂不支持切换回旧会话")
        )
    }

    private func sessionRowContent(_ session: SessionSummary,
                                   title: String,
                                   readOnly: Bool = false) -> some View {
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
            if readOnly {
                Text("只读")
                    .font(DesignTokens.fontMicro.weight(.medium))
                    .foregroundStyle(theme.onSurfaceVariant)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(theme.surfaceContainerHigh)
                    .clipShape(Capsule())
                    .padding(.top, 3)
            }
            if session.isCurrent, sidecar.chatState?.busy ?? false {
                Circle().fill(theme.ok).frame(width: 7, height: 7)
                    .padding(.top, 5)
                    .accessibilityHidden(true)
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
            // Same header row height as the chat capsule and workstation
            // tabs, so the three in-card toolbars share one horizontal line.
            .frame(height: DesignTokens.panelHeaderHeight)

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
        // Centre the 32pt first button in the shared 48pt header row.
        .padding(.top, (DesignTokens.panelHeaderHeight - 32) / 2)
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
                .accessibilityLabel("主题色 \(preset.name)")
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
            .accessibilityLabel("自定义主题色")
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

/// A quoted excerpt attached to the next message. It renders as a removable
/// pill in the composer instead of pasting raw text into the input field.
struct QuotePill: Identifiable, Equatable {
    let id = UUID()
    let text: String
}

// MARK: - Chat panel

/// Footnote reference tap payload: the scroll target (a footnote block's
/// view id) plus a nonce so tapping the same reference twice still fires
/// the change that drives `proxy.scrollTo`.
private struct FootnoteJump: Equatable {
    var anchor: String
    var nonce: Int
}

/// Composer-only state. Keeping it in one value type drops the panel from
/// ten independent @State properties to four while preserving the exact
/// single-row-to-stacked transition required by NO-UI-01.
private struct ChatComposerState {
    var draft = ""
    var attachments: [String] = []
    var quotePills: [QuotePill] = []
    var uploading = false
    var uploadError: String?
    var composerExpanded = false
    var composerFocused = false
    var composerFieldHeight: CGFloat = 29
}

struct ChatPanelView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @EnvironmentObject private var workStore: WorkSurfaceStore
    @Environment(\.rallyTheme) private var theme
    @Binding var highlightedID: String?
    var onOpenOverview: () -> Void
    /// Footnote reference taps: scroll target plus a nonce so tapping the
    /// same reference twice still fires the change.
    @State private var footnoteJump: FootnoteJump?
    @State private var composerState = ChatComposerState()
    /// Set when chat:abort fails, so a broken stop is visible instead of
    /// leaving the reply streaming with no way to tell why.
    @State private var stopError: String?
    /// True while the reader sits at the newest message. Streaming text
    /// only auto-scrolls in that state; scrolling up to read history
    /// stops the follow until the reader returns to the bottom.
    @State private var followBottom = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var draft: String {
        get { composerState.draft }
        nonmutating set { composerState.draft = newValue }
    }
    private var attachments: [String] {
        get { composerState.attachments }
        nonmutating set { composerState.attachments = newValue }
    }
    private var quotePills: [QuotePill] {
        get { composerState.quotePills }
        nonmutating set { composerState.quotePills = newValue }
    }
    private var uploading: Bool {
        get { composerState.uploading }
        nonmutating set { composerState.uploading = newValue }
    }
    private var uploadError: String? {
        get { composerState.uploadError }
        nonmutating set { composerState.uploadError = newValue }
    }
    private var composerExpanded: Bool {
        get { composerState.composerExpanded }
        nonmutating set { composerState.composerExpanded = newValue }
    }
    private var composerFocused: Bool {
        get { composerState.composerFocused }
        nonmutating set { composerState.composerFocused = newValue }
    }
    private var composerFieldHeight: CGFloat {
        get { composerState.composerFieldHeight }
        nonmutating set { composerState.composerFieldHeight = newValue }
    }

    private var messages: [ChatLine] { sidecar.chatState?.messages ?? [] }
    /// Lines with drawable content. The runtime emits assistant turns that
    /// carry no prose and no renderable block between tool rounds; filtering
    /// them here keeps their spacing out of the list entirely.
    private var visibleMessages: [ChatLine] { messages.filter(\.hasDisplayableContent) }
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
            if let stopError {
                Text(stopError)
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

    // Frosted header: the presence capsule is the visual anchor of the
    // chat card. Search lives in the left nav and the 视图 menu, not here;
    // a second icon was duplicate chrome.
    private var header: some View {
        ZStack {
            PresenceCapsuleView { onOpenOverview() }
        }
        .padding(.horizontal, 16)
        .frame(height: DesignTokens.panelHeaderHeight)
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
                messageStack
            }
            .onAppear {
                // Open at the newest message. The pin observer seeds itself
                // from the geometry right after this scroll lands.
                DispatchQueue.main.async { scrollToBottom(proxy, force: true) }
            }
            .onChange(of: messages.count) { _, _ in
                scrollToBottom(proxy)
            }
            .onChange(of: messages.last) { _, _ in
                // Text, blocks and tool status all live on this line, so a
                // single equality check covers every streaming update.
                scrollToBottom(proxy)
            }
            .onChange(of: highlightedID) { _, newValue in
                if let newValue {
                    withAnimation(.easeOut(duration: 0.3)) {
                        proxy.scrollTo(newValue, anchor: .center)
                    }
                } else {
                    scrollToBottom(proxy, force: true)
                }
            }
            .onChange(of: footnoteJump) { _, jump in
                guard let jump else { return }
                withAnimation(.easeOut(duration: 0.3)) {
                    proxy.scrollTo(jump.anchor, anchor: .center)
                }
            }
        }
    }

    private var messageStack: some View {
        // Measured: with NSTextView-backed blocks a LazyVStack costs ~5.5 ms
        // per scrolled frame (it tears down and rebuilds rows), while a plain
        // VStack costs ~0.4 ms and only pays once at open (~0.3 s for 60
        // long messages). Chat history is bounded, so scrolling wins.
        VStack(spacing: 16) {
            Color.clear.frame(height: 56)
            if visibleMessages.isEmpty {
                welcome
            }
            ForEach(visibleMessages) { message in
                MessageView(message: message,
                            highlighted: message.id == highlightedID,
                            onQuote: insertQuote,
                            onPrompt: sendPrompt,
                            onLink: { url in
                                // Baseline behaviour: markdown links open in
                                // the embedded browser tab.
                                workStore.open(toolID: "browser")
                                workStore.pendingURL = url
                            },
                            onFootnoteRef: { anchor in
                                footnoteJump = FootnoteJump(
                                    anchor: anchor,
                                    nonce: (footnoteJump?.nonce ?? -1) + 1)
                            })
                    .equatable()
                    .id(message.id)
            }
            Color.clear.frame(height: 8)
        }
        .frame(maxWidth: DesignTokens.contentMaxWidth)
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity)
        // Real geometry, not view visibility: the clip view reports the
        // reader's position, so growing content never flips the pin and
        // streaming never competes with a manual scroll.
        .background(BottomPinObserver { pinned in
            followBottom = pinned
        })
    }

    /// Follow the stream only when the reader already sits at the bottom.
    /// Streaming growth snaps without animation: a queued 0.25s animation on
    /// every token is exactly what used to fight the scroll and jitter.
    private func scrollToBottom(_ proxy: ScrollViewProxy, force: Bool = false) {
        guard force || followBottom, let last = visibleMessages.last else { return }
        if force {
            withAnimation(.easeOut(duration: 0.25)) {
                proxy.scrollTo(last.id, anchor: .bottom)
            }
        } else {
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
        VStack(alignment: .leading, spacing: 6) {
            if !attachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(attachments, id: \.self) { path in
                            attachmentChip(path)
                        }
                    }
                }
            }
            if !quotePills.isEmpty {
                // Quoted excerpts live here as pills; raw text never enters
                // the field. Sending turns them into markdown block quotes.
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(quotePills) { pill in
                            quotePillView(pill)
                        }
                    }
                }
            }
            if composerExpanded {
                // Only once the draft wraps at full width: text owns the
                // full row and the buttons move below it.
                VStack(alignment: .leading, spacing: 6) {
                    composerField
                        .frame(maxWidth: .infinity, alignment: .leading)
                    HStack(alignment: .center, spacing: 6) {
                        composerToolsMenu
                        Spacer(minLength: 8)
                        sendButton
                    }
                }
            } else {
                // Resting and one-line state: the original single row with
                // everything on one centre line, so the + never drifts.
                HStack(alignment: .center, spacing: 8) {
                    composerToolsMenu
                    composerField
                        .frame(maxWidth: .infinity, alignment: .leading)
                    sendButton
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: DesignTokens.contentMaxWidth)
        .background(theme.surfaceContainerHigh.opacity(0.94))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusComposer))
        .overlay(
            // Neutral outline at every state: input fields must never grow a
            // focus-coloured border (NO-UI-02).
            RoundedRectangle(cornerRadius: DesignTokens.radiusComposer)
                .stroke(theme.outlineVariant.opacity(0.6), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 14, y: 4)
        .frame(maxWidth: .infinity)
        .animation(DesignTokens.motion(DesignTokens.springLayout,
                                       reduceMotion: reduceMotion),
                   value: attachments)
        .onAppear { composerFocused = true }
        .onChange(of: draft.isEmpty) { _, isEmpty in
            if isEmpty { composerExpanded = false }
            DispatchQueue.main.async { composerFocused = true }
        }
        .onChange(of: composerExpanded) { _, _ in
            // The two states are separate view trees, so the field is
            // rebuilt; put the caret back so typing continues seamlessly.
            DispatchQueue.main.async { composerFocused = true }
        }
    }

    /// One definition shared by both composer states. The text view reflows
    /// on every keystroke and reports its own laid-out height; the composer
    /// switches to the stacked layout as soon as the draft wraps.
    ///
    /// The height is kept in SwiftUI state and applied as a frame: an
    /// NSViewRepresentable whose content grows does not invalidate SwiftUI's
    /// layout by itself, so without this the field stayed one line tall and
    /// clipped the wrapped text.
    private var composerField: some View {
        ZStack(alignment: .topLeading) {
            if draft.isEmpty {
                Text("给 \(sidecar.identityState?["name"]?.stringValue ?? "Rally") 发消息…")
                    .font(DesignTokens.fontBodyPlus)
                    .foregroundStyle(theme.onSurfaceVariant)
                    .padding(.vertical, 6)
                    .allowsHitTesting(false)
            }
            ComposerTextView(
                text: $composerState.draft,
                isFocused: $composerState.composerFocused,
                font: .systemFont(ofSize: 14.5),
                textColor: NSColor(theme.onSurface),
                lineLimit: 6,
                onHeightChange: { height in
                    if abs(composerFieldHeight - height) > 0.5 {
                        composerFieldHeight = height
                    }
                    // The single-row layout wraps inside its narrow column;
                    // once it grows past one line, latch the stacked layout.
                    // Only an empty draft resets it, so a wrap boundary cannot
                    // make the two states flip back and forth.
                    if !composerExpanded, height > 36 { composerExpanded = true }
                },
                onSubmit: { sendDraft() }
            )
            .frame(height: composerFieldHeight)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A single "+" carries everything the composer can attach: files, a
    /// task mention, or a quote of the last reply. They used to be three
    /// separate icons, which crowded the field for a secondary action.
    private var composerToolsMenu: some View {
        Menu {
            Button {
                pickAttachments()
            } label: {
                Label("添加附件", systemImage: "paperclip")
            }
            Button {
                quoteLastReply()
            } label: {
                Label("引用上一条回复", systemImage: "text.quote")
            }
            .disabled(!messages.contains { $0.role == "assistant" })
            if !recentTasks.isEmpty {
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
            // The original resting-state look: a plain glyph, no frame or
            // border, vertically centred in whichever row holds it.
            Image(systemName: "plus")
                .font(DesignTokens.fontBody.weight(.medium))
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: 30, height: 30)
                .contentShape(Circle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("添加附件、引用任务或引用上一条回复")
    }

    /// A quoted excerpt shown as a removable pill above the field.
    private func quotePillView(_ pill: QuotePill) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "text.quote")
                .font(DesignTokens.fontMicro)
            Text(pill.text.replacingOccurrences(of: "\n", with: " "))
                .font(DesignTokens.fontCaption)
                .lineLimit(1)
                .frame(maxWidth: 220, alignment: .leading)
            Button {
                quotePills.removeAll { $0.id == pill.id }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 8, weight: .bold))
                    .frame(width: 14, height: 14)
                    .background(theme.onSurfaceVariant.opacity(0.14))
                    .clipShape(Circle())
            }
            .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
            .help("移除引用")
        }
        .foregroundStyle(theme.onSecondaryContainer)
        .padding(.leading, 10)
        .padding(.trailing, 5)
        .padding(.vertical, 4)
        .background(theme.secondaryContainer)
        .clipShape(Capsule())
        .help(pill.text)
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

    /// Mirrors Electron's ChatPanel exactly: while a reply streams the same
    /// control sends when the draft has content (the runtime queues it) and
    /// turns into stop only when the draft is empty.
    private var sendButton: some View {
        let showStop = busy && !canSend
        let active = canSend || showStop
        return Button {
            if showStop {
                Task {
                    if await sidecar.stopChat() {
                        stopError = nil
                    } else {
                        stopError = sidecar.lastError ?? "停止失败，请重试"
                    }
                }
            } else {
                sendDraft()
            }
        } label: {
            Image(systemName: showStop ? "stop.fill" : "arrow.up")
                .font(DesignTokens.fontBody.weight(.semibold))
                .foregroundStyle(showStop ? theme.surface
                                          : canSend && !uploading ? theme.onPrimary
                                                                  : theme.onSurfaceVariant.opacity(0.6))
                .frame(width: 34, height: 34)
                .background(showStop ? theme.onSurface
                            : canSend && !uploading ? theme.primary
                                                    : theme.surfaceContainerHighest)
                .clipShape(RoundedRectangle(cornerRadius: showStop ? 11 : canSend ? 13 : 20))
        }
        .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
        .disabled(!active || uploading)
        .keyboardShortcut(.return, modifiers: .command)
        .help(showStop ? "停止生成"
              : uploading ? "附件上传中…"
              : busy ? "加入消息队列（⌘↩）" : "发送（⌘↩）")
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
        insertQuote(last.text)
    }

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !attachments.isEmpty
            || !quotePills.isEmpty
    }

    /// Attach an excerpt as a pill. The field itself stays empty; the quote
    /// becomes a markdown block quote only at send time.
    private func insertQuote(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if !quotePills.contains(where: { $0.text == trimmed }) {
            quotePills.append(QuotePill(text: trimmed))
        }
        composerFocused = true
    }

    /// Run a prepared prompt from the selection toolbar through the runtime.
    private func sendPrompt(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        followBottom = true
        Task { await sidecar.send(trimmed) }
    }

    /// Quote pills are expanded into block quotes here, so the model sees
    /// what the user quoted while the composer keeps its clean pill row.
    private func messagePayload(_ text: String) -> String {
        let quotes = quotePills.map { pill in
            pill.text.components(separatedBy: "\n")
                .map { "> \($0)" }
                .joined(separator: "\n")
        }.joined(separator: "\n\n")
        return [quotes, text].filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    private func sendDraft() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend, !uploading else { return }
        stopError = nil
        let payload = messagePayload(text)
        let paths = attachments
        if paths.isEmpty {
            draft = ""
            quotePills = []
            followBottom = true
            Task { await sidecar.send(payload) }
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
                if await sidecar.send(payload, attachments: resourceIDs) {
                    draft = ""
                    attachments = []
                    quotePills = []
                    followBottom = true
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
    nonisolated let message: ChatLine
    nonisolated var highlighted: Bool = false
    /// Pull the whole bubble into the composer.
    var onQuote: (String) -> Void = { _ in }
    /// Send a prepared prompt (translation, explanation, summary, search).
    var onPrompt: (String) -> Void = { _ in }
    /// Open a markdown link/image in the embedded browser tab.
    var onLink: (URL) -> Void = { _ in }
    /// Scroll the reader to a footnote definition anchor.
    var onFootnoteRef: (String) -> Void = { _ in }

    @State private var hovering = false
    @State private var selectedText: String?
    @State private var selectionRect: CGRect?

    var body: some View {
        content
            .padding(highlighted ? 6 : 0)
            .background(highlighted ? theme.secondaryContainer.opacity(0.55) : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
            .coordinateSpace(name: "message")
            .overlay(alignment: .bottomTrailing) { hoverBar }
            .overlay(alignment: .topLeading) { selectionBar }
            .onHover { hovering = $0 }
    }

    // MARK: Bubble hover actions

    @ViewBuilder
    private var hoverBar: some View {
        if hovering, message.role != "system", message.hasDisplayableContent {
            HStack(spacing: 2) {
                bubbleButton("doc.on.doc", help: "复制") { copyMessage() }
                bubbleButton("arrowshape.turn.up.left", help: "引用到输入框") {
                    onQuote(message.text)
                }
                Menu {
                    Button("插入到输入框") { onQuote(message.text) }
                    Button("复制纯文本") { copyMessage() }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onSurfaceVariant)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(theme.surfaceContainerHigh.opacity(0.96))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.4), lineWidth: 1))
            .padding(6)
            .transition(.opacity)
        }
    }

    private func bubbleButton(_ icon: String, help: String,
                              action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: 24, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
    }

    // MARK: Selected-text toolbar

    @ViewBuilder
    private var selectionBar: some View {
        if let selected = selectedText, !selected.isEmpty {
            HStack(spacing: 2) {
                selectionButton("追问") { onQuote(selected) }
                selectionButton("AI搜索") {
                    onPrompt("请搜索并总结以下内容：\n\n\(selected)")
                }
                selectionButton("复制") { copy(selected) }
                selectionButton("翻译") {
                    onPrompt("请把以下内容翻译成中文：\n\n\(selected)")
                }
                selectionButton("解释") {
                    onPrompt("请解释以下内容：\n\n\(selected)")
                }
                selectionButton("总结") {
                    onPrompt("请总结以下内容：\n\n\(selected)")
                }
                Menu {
                    Button("插入到输入框") { onQuote(selected) }
                    Button("复制纯文本") { copy(selected) }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onSurfaceVariant)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(theme.surfaceContainerHigh.opacity(0.98))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.45), lineWidth: 1))
            .shadow(color: .black.opacity(0.16), radius: 8, y: 2)
            .fixedSize()
            // Sit just above the first selected line, measured in the same
            // "message" space the text blocks report their frames in.
            .offset(x: max(0, selectionRect?.minX ?? 0),
                    y: max(0, (selectionRect?.minY ?? 0) - 36))
            .transition(.opacity.combined(with: .scale(scale: 0.96)))
        }
    }

    private func selectionButton(_ title: String,
                                 action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(title)
    }

    private func copyMessage() {
        copy(message.text)
    }

    private func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    /// What actually gets drawn for an assistant line: prose segments,
    /// collapsible thinking, and grouped tool calls, in the order the model
    /// produced them. Consecutive tool blocks merge into one group.
    private enum DisplayBlock: Identifiable {
        case text(id: String, text: String)
        case thinking(id: String, text: String)
        case tools(id: String, calls: [ToolCall])

        var id: String {
            switch self {
            case .text(let id, _), .thinking(let id, _), .tools(let id, _): return id
            }
        }
    }

    private var displayBlocks: [DisplayBlock] {
        let callsById = Dictionary(
            uniqueKeysWithValues: (message.toolCalls ?? []).map { ($0.id, $0) })
        var result: [DisplayBlock] = []
        var index = 0
        for block in message.blocks ?? [] {
            defer { index += 1 }
            switch block.type {
            case "text":
                if let value = block.text,
                   !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    result.append(.text(id: "\(message.id):t\(index)", text: value))
                }
            case "thinking":
                if let value = block.text,
                   !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    result.append(.thinking(id: "\(message.id):h\(index)", text: value))
                }
            case "tool":
                guard let callId = block.toolCallId, let call = callsById[callId] else { continue }
                if let lastIndex = result.indices.last,
                   case .tools(let groupId, var grouped) = result[lastIndex] {
                    grouped.append(call)
                    result[lastIndex] = .tools(id: groupId, calls: grouped)
                } else {
                    result.append(.tools(id: "\(message.id):g\(index)", calls: [call]))
                }
            default:
                break
            }
        }
        // Lines from before blocks existed only carry plain text.
        if result.isEmpty,
           !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            result.append(.text(id: "\(message.id):raw", text: message.text))
        }
        return result
    }

    @ViewBuilder
    private var content: some View {
        switch message.role {
        case "user":
            HStack {
                Spacer(minLength: 80)
                SelectableBlock(text: message.text,
                                font: .systemFont(ofSize: 14),
                                color: NSColor(theme.onPrimaryContainer),
                                lineSpacing: 5,
                                hugContent: true,
                                onSelection: { text, rect in
                                    selectedText = text
                                    selectionRect = rect
                                })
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
            if displayBlocks.isEmpty {
                // No prose and no renderable block: the runtime emits these
                // between tool rounds. Draw nothing instead of an empty
                // bubble with avatar and padding.
                EmptyView()
            } else {
                HStack(alignment: .top, spacing: 10) {
                    MascotImage(size: 28, showStatus: false, animated: false)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(displayBlocks.enumerated()), id: \.offset) { pair in
                            switch pair.element {
                            case .text(let id, let text):
                                MarkdownText(text: text,
                                             streamID: id,
                                             onSelection: { selected, rect in
                                                 selectedText = selected
                                                 selectionRect = rect
                                             },
                                             onLink: onLink,
                                             onFootnoteRef: { ref in
                                                 onFootnoteRef("footnote-\(id)-\(ref)")
                                             })
                                    .equatable()
                                    .id(id)
                            case .thinking(let id, let text):
                                ThinkingBlockView(text: text, streaming: message.streaming)
                                    .id(id)
                            case .tools(let id, let calls):
                                ToolCallsView(calls: calls)
                                    .id(id)
                            }
                        }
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
}

/// Collapsible thinking segment. Collapsed by default; the label flips to
/// "收起思考" while open. No chevron glyph by design.
struct ThinkingBlockView: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let text: String
    let streaming: Bool
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(DesignTokens.motion(DesignTokens.springFast,
                                                  reduceMotion: reduceMotion)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(DesignTokens.fontCaption)
                    Text(streaming ? "思考中…" : expanded ? "收起思考" : "思考内容")
                        .font(DesignTokens.fontLabel.weight(.medium))
                }
                .foregroundStyle(theme.onSurfaceVariant)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(expanded ? "收起思考内容" : "展开思考内容")
            if expanded {
                Text(text)
                    .font(DesignTokens.fontCaption)
                    .lineSpacing(4)
                    .foregroundStyle(theme.onSurfaceVariant)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 20)
            }
        }
    }
}

/// Tool invocations attached to one assistant turn: status, name, input
/// excerpt and elapsed time, one row per call.
struct ToolCallsView: View {
    @Environment(\.rallyTheme) private var theme
    let calls: [ToolCall]

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(calls) { call in
                HStack(spacing: 6) {
                    statusIcon(call)
                    Text(call.name)
                        .font(DesignTokens.fontLabel.weight(.medium))
                        .foregroundStyle(theme.onSurface)
                        .lineLimit(1)
                    Text(call.input)
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onSurfaceVariant)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 4)
                    if let elapsed = elapsed(call) {
                        Text(elapsed)
                            .font(DesignTokens.fontMicro)
                            .foregroundStyle(theme.onSurfaceVariant)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(theme.surfaceContainerLow)
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
            }
        }
    }

    @ViewBuilder
    private func statusIcon(_ call: ToolCall) -> some View {
        switch call.status {
        case "running":
            ProgressView().controlSize(.mini)
        case "error":
            Image(systemName: "exclamationmark.circle.fill")
                .font(DesignTokens.fontMicro)
                .foregroundStyle(theme.error)
        case "interrupted":
            Image(systemName: "pause.circle")
                .font(DesignTokens.fontMicro)
                .foregroundStyle(theme.onSurfaceVariant)
        default:
            Circle()
                .fill(theme.ok)
                .frame(width: 6, height: 6)
        }
    }

    private func elapsed(_ call: ToolCall) -> String? {
        guard let endedAt = call.endedAt else { return nil }
        let seconds = max(0, (endedAt - call.startedAt) / 1000)
        if seconds < 1 { return String(format: "%.1fs", seconds) }
        if seconds < 60 { return "\(Int(seconds))s" }
        return "\(Int(seconds / 60))m"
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
        guard sidecar.isRunning else { return "未连接" }
        return sidecar.eventsHealthy ? "待命" : "连接中断，重连中"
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
                    .fill(!sidecar.isRunning ? theme.error
                          : sidecar.eventsHealthy ? theme.ok : theme.warn)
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

    /// Five filters with real counts. `scheduled` is deliberately absent:
    /// TaskSummary carries no schedule field and schedules live on their
    /// own channel, so a "定时 0" chip was a fake entry.
    private let filters: [(id: String, title: String)] = [
        ("all", "全部"), ("running", "进行中"),
        ("queued", "排队"), ("attention", "需处理"), ("done", "已完成"),
    ]

    private func matches(_ task: TaskSummary, _ id: String) -> Bool {
        switch id {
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
            .accessibilityLabel("编辑身份")
        }
    }

    private var identityStatus: String {
        let running = tasks.filter {
            ["running", "working", "executing"].contains($0.status)
        }.count
        let pending = tasks.filter { $0.needsApproval }.count
        if pending > 0 { return "\(pending) 项待你确认" }
        if running > 0 { return "\(running) 项任务执行中" }
        guard sidecar.isRunning else { return "未连接" }
        return sidecar.eventsHealthy ? "待命" : "连接中断，重连中"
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
                        .accessibilityHidden(true)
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
        .accessibilityElement(children: .combine)
        .accessibilityLabel("任务 \(task.title)，状态 \(task.statusText)")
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
        .accessibilityLabel(help.isEmpty ? systemName : help)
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
        .accessibilityLabel(help.isEmpty ? systemName : help)
    }
}

/// Reports whether the surrounding scroll view is parked at the bottom.
/// SwiftUI on macOS 14 has no scroll-offset API, so this reads the real
/// NSScrollView geometry instead of inferring from a content view's
/// appear/disappear (which fires from lazy prefetch and made the pin
/// flicker). Only threshold crossings are emitted.
struct BottomPinObserver: NSViewRepresentable {
    var onPinChange: (Bool) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = Probe()
        view.onPinChange = onPinChange
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        (nsView as? Probe)?.onPinChange = onPinChange
    }

    @MainActor
    final class Probe: NSView {
        var onPinChange: ((Bool) -> Void)?
        private var lastPinned: Bool?
        private var reportedOnce = false
        private var attached = false

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            // SwiftUI finishes inserting the scroll view after this call.
            DispatchQueue.main.async { [weak self] in self?.attach() }
        }

        /// layout() gives a second chance if the scroll view was not there
        /// yet; it is a no-op once attached.
        override func layout() {
            super.layout()
            if !attached { attach() }
        }

        deinit {
            NotificationCenter.default.removeObserver(self)
        }

        private func attach() {
            guard !attached, let scroll = enclosingScrollView else { return }
            attached = true
            NotificationCenter.default.removeObserver(self)
            // Only the clip view: content growth (streaming) must not count
            // as the reader leaving the bottom.
            scroll.contentView.postsBoundsChangedNotifications = true
            NotificationCenter.default.addObserver(
                self, selector: #selector(geometryChanged),
                name: NSView.boundsDidChangeNotification, object: scroll.contentView)
            evaluate()
        }

        @objc private func geometryChanged() {
            evaluate()
        }

        private func evaluate() {
            guard let scroll = enclosingScrollView, let document = scroll.documentView else { return }
            let distance = document.frame.height - scroll.contentView.bounds.maxY
            let pinned = distance <= 24
            let previous = lastPinned
            lastPinned = pinned
            // The first reading describes where the empty/short list starts,
            // not a user decision; seeding "not pinned" there would disable
            // auto-follow before the first scroll ever happened.
            guard reportedOnce else {
                reportedOnce = true
                return
            }
            guard pinned != previous else { return }
            onPinChange?(pinned)
        }
    }
}

extension MessageView: Equatable {
    nonisolated static func == (left: MessageView, right: MessageView) -> Bool {
        left.message == right.message && left.highlighted == right.highlighted
    }
}
