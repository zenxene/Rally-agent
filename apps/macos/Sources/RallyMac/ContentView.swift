import SwiftUI
import AppKit

/// M1.6 main interface: three-column skeleton (left nav + conversation
/// surface + overview workstation), barHeight=40 coaxial top bar, panel
/// radius 14, MD3 tokens from the pre-generated preset table. The mascot
/// is a static placeholder; MochiMascotSvg animation is a later milestone.
struct ContentView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage("rally.seedPreset") private var seedPreset = "mist"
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
        RallyTheme.preset(seedPreset, dark: colorScheme == .dark)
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
                            onNewConversation: newConversation,
                            onSearch: { showSearch = true },
                            onSettings: { showSettings = true },
                            onCurrentConversation: { highlightedID = nil })
                    .frame(width: leftCollapsed
                           ? DesignTokens.sidebarRailWidth
                           : DesignTokens.sidebarWidth)

                GeometryReader { geo in
                    HStack(spacing: 0) {
                        ZStack(alignment: .topTrailing) {
                            ChatPanelView(highlightedID: $highlightedID,
                                          onNewConversation: newConversation,
                                          onCompact: { Task { await sidecar.compactChat() } },
                                          onSearch: { showSearch = true },
                                          onSettings: { showSettings = true },
                                          onOpenOverview: {
                                              withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
                                                  rightOpen = true
                                                  workStore.closeAll()
                                              }
                                          })
                            if workStore.isOpen && rightOpen {
                                OverviewFloatingCard()
                                    .padding(.top, 72)
                                    .padding(.trailing, 16)
                                    .transition(.opacity.combined(with: .move(edge: .top)))
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(theme.surface)
                        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusPanel))
                        .shadow(color: .black.opacity(0.10), radius: 16, y: 4)

                        if rightOpen {
                            divider(totalWidth: geo.size.width)

                            Group {
                                if workStore.isOpen {
                                    WorkSurfaceView()
                                } else {
                                    WorkstationView(onSettings: { showSettings = true })
                                }
                            }
                            .frame(width: max(330, geo.size.width * ratio - 8))
                            .frame(maxHeight: .infinity)
                            .background(theme.surface)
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
        .animation(.spring(response: 0.45, dampingFraction: 0.86), value: rightOpen)
        .animation(.spring(response: 0.45, dampingFraction: 0.86), value: leftCollapsed)
        .animation(.spring(response: 0.45, dampingFraction: 0.86), value: workStore.isOpen)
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
            SettingsSheet(seedPreset: $seedPreset, themeMode: $themeMode)
                .environment(\.rallyTheme, theme)
                .environmentObject(sidecar)
        }
        .background {
            Group {
                Button("") {
                    withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
                        leftCollapsed.toggle()
                    }
                }
                .keyboardShortcut("b", modifiers: .command)
                Button("") {
                    withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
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
                .animation(.spring(response: 0.3, dampingFraction: 0.8), value: dragging)
        }
        .frame(width: 8)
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
                withAnimation(.spring(response: 0.4, dampingFraction: 0.85)) {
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
/// new / compact / settings, work-surface tool entries and the one and
/// only right-panel toggle at the trailing end. Every control is wired.
struct TitleBarView: View {
    @Environment(\.rallyTheme) private var theme
    @EnvironmentObject private var workStore: WorkSurfaceStore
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
                withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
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
            ForEach(WorkSurfaceRegistry.tools.filter { $0.id != "task" }) { tool in
                RoundIconButton(systemName: tool.icon, help: "打开\(tool.title)",
                                filled: workStore.activeTab?.toolID == tool.id,
                                size: 28) {
                    withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
                        rightOpen = true
                        workStore.open(toolID: tool.id)
                    }
                }
            }
            RoundIconButton(systemName: "sidebar.right",
                            help: rightOpen ? "收起右侧栏 (⌥⌘B)" : "打开右侧栏 (⌥⌘B)",
                            filled: rightOpen, size: 28) {
                withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) { rightOpen.toggle() }
            }
        }
        .padding(.trailing, DesignTokens.space3)
        .frame(height: DesignTokens.barHeight)
        .background(theme.surfaceContainer)
    }
}

// MARK: - Left navigation

/// M1.6 left nav (240px, collapsible to a 56px icon rail with ⌘B).
/// Session/project rows are placeholders: the sidecar does not expose a
/// session list yet (M2), so only the current conversation is real.
struct LeftNavView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    let collapsed: Bool
    @Binding var seedPreset: String
    @Binding var themeMode: String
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
            Button(action: onCurrentConversation) {
                navRow(icon: "bubble.left", title: currentTitle, selected: true)
            }
            .buttonStyle(.plain)
            .help("回到当前对话")
            // Placeholder: history arrives with the M2 session-list RPC.
            Text("历史会话将在 M2 接入")
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant.opacity(0.7))
                .padding(.horizontal, DesignTokens.space3)

            Spacer()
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
            MascotPlaceholder(size: 28)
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
            MascotPlaceholder(size: 32)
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
    var onNewConversation: () -> Void
    var onCompact: () -> Void
    var onSearch: () -> Void
    var onSettings: () -> Void
    var onOpenOverview: () -> Void
    @State private var draft = ""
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
            composer
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 16)
        }
    }

    // 64px frosted header fading into the message list, as in the original.
    private var header: some View {
        HStack(spacing: 8) {
            RoundIconButton(systemName: "square.and.pencil", help: "新建对话 (⌘N)") {
                onNewConversation()
            }
            if sidecar.chatState?.header.showCompact ?? false {
                RoundIconButton(systemName: "wand.and.stars", help: "整理上下文") {
                    onCompact()
                }
            }
            Spacer()
            PresenceCapsuleView { onOpenOverview() }
            Spacer()
            RoundIconButton(systemName: "magnifyingglass", help: "搜索 (⌘K)") {
                onSearch()
            }
            RoundIconButton(systemName: "gearshape", help: "设置 (⌘,)") {
                onSettings()
            }
        }
        .padding(.horizontal, 16)
        .frame(height: 64)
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
                    Color.clear.frame(height: 72)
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
            MascotPlaceholder(size: 128)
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

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 6) {
            IconButtonView(systemName: "paperclip", help: "添加附件") {
                pickAttachments()
            }
            IconButtonView(systemName: "text.quote", help: "引用上一条回复") {
                quoteLastReply()
            }
            TextField("给 \(sidecar.identityState?["name"]?.stringValue ?? "Rally") 发消息…", text: $draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(DesignTokens.fontBodyPlus)
                .lineLimit(1...6)
                .focused($composerFocused)
                .padding(.vertical, 7)
            if busy {
                Button {
                    Task { await sidecar.stopChat() }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(DesignTokens.fontCaption.weight(.semibold))
                        .foregroundStyle(theme.onError)
                        .frame(width: 34, height: 34)
                        .background(theme.error)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .help("停止生成")
            } else {
                Button(action: sendDraft) {
                    Image(systemName: "arrow.up")
                        .font(DesignTokens.fontBody.weight(.semibold))
                        .foregroundStyle(theme.onPrimary)
                        .frame(width: 34, height: 34)
                        .background(canSend ? theme.primary : theme.surfaceContainerHighest)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .keyboardShortcut(.return, modifiers: .command)
                .help("发送（⌘↩）")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: DesignTokens.contentMaxWidth)
        .background(theme.surfaceContainerHigh.opacity(0.94))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusPanel))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusPanel)
                .stroke(theme.outlineVariant.opacity(0.6), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 14, y: 4)
        .frame(maxWidth: .infinity)
        .onAppear { composerFocused = true }
    }

    private func pickAttachments() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.prompt = "添加"
        if panel.runModal() == .OK {
            let paths = panel.urls.map { $0.path }.joined(separator: "\n")
            draft = draft.isEmpty ? paths + "\n" : draft + "\n" + paths + "\n"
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
    }

    private func sendDraft() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        Task { await sidecar.send(text) }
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
                MascotPlaceholder(size: 28)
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
                MascotPlaceholder(size: 26)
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
    var onSettings: () -> Void
    @State private var newestFirst = true
    @State private var filter = "all"

    private var tasks: [TaskSummary] { sidecar.taskBoard?.tasks ?? [] }

    private let filters: [(id: String, title: String)] = [
        ("all", "全部"), ("attention", "待确认"), ("running", "运行中"),
        ("done", "已完成"), ("failed", "失败"),
    ]

    private func matches(_ task: TaskSummary, _ id: String) -> Bool {
        switch id {
        case "attention":
            return task.needsApproval
                || ["needs_gate", "needs_answer", "pending_approval", "blocked", "waiting"].contains(task.status)
        case "running":
            return ["running", "working", "executing"].contains(task.status)
        case "done":
            return ["done", "completed", "succeeded"].contains(task.status)
        case "failed":
            return ["failed", "error", "cancelled", "interrupted"].contains(task.status)
        default:
            return true
        }
    }

    private var visibleTasks: [TaskSummary] {
        tasks.filter { matches($0, filter) }
            .sorted { newestFirst ? $0.createdAt > $1.createdAt : $0.createdAt < $1.createdAt }
    }

    var body: some View {
        VStack(spacing: 0) {
            tabHeader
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
                            MascotPlaceholder(size: 80)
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
                                    withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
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
                .padding(.horizontal, 24)
                .padding(.bottom, 24)
            }
        }
    }

    /// Overview header: tool entries open work-surface tabs. The only
    /// right-panel toggle lives in the top bar (no duplicate here).
    private var tabHeader: some View {
        HStack(spacing: 2) {
            tab("wrench.and.screwdriver", "工位", active: true) { workStore.closeAll() }
            ForEach(WorkSurfaceRegistry.tools.filter { $0.id != "task" }) { tool in
                tab(tool.icon, tool.title, active: false) {
                    withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
                        workStore.open(toolID: tool.id)
                    }
                }
            }
        }
        .padding(4)
        .background(theme.surfaceContainerHigh.opacity(0.92))
        .clipShape(Capsule())
        .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.4), lineWidth: 1))
        .frame(maxWidth: .infinity)
        .frame(height: 64)
    }

    private func tab(_ icon: String, _ title: String, active: Bool,
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(DesignTokens.fontCaption.weight(.medium))
                Text(title)
                    .font(DesignTokens.fontLabel)
            }
            .foregroundStyle(active ? theme.onSecondaryContainer : theme.onSurfaceVariant)
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(active ? theme.secondaryContainer : Color.clear)
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
        .help(active ? title : "在工作面打开\(title)")
    }

    private var businessCard: some View {
        VStack(spacing: 0) {
            MascotPlaceholder(size: 80)
                .overlay(alignment: .bottomTrailing) {
                    Button(action: onSettings) {
                        Image(systemName: "pencil")
                            .font(DesignTokens.fontCaption.weight(.medium))
                            .foregroundStyle(theme.onSurfaceVariant)
                            .frame(width: 28, height: 28)
                            .background(.ultraThinMaterial)
                            .clipShape(Circle())
                            .overlay(Circle().stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .help("编辑身份")
                    .offset(x: 4, y: 4)
                }
            Text(sidecar.identityState?["name"]?.stringValue ?? "Rally")
                .font(DesignTokens.fontIdentity)
                .padding(.top, 16)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 8)
    }

    private func filterChip(_ id: String, _ title: String) -> some View {
        let count = tasks.filter { matches($0, id) }.count
        let selected = filter == id
        return Button {
            filter = id
        } label: {
            HStack(spacing: 5) {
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
        .buttonStyle(.plain)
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
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusInner)
                .stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1)
        )
    }
}

// MARK: - Mascot & critters

/// Static placeholder for MochiMascotSvg (1,915 lines in the original);
/// the animated mascot is ported in a later milestone. Do not present
/// this as the finished mascot.
struct MascotPlaceholder: View {
    @Environment(\.rallyTheme) private var theme
    let size: CGFloat

    var body: some View {
        ZStack {
            // Ears
            Circle()
                .fill(theme.primaryContainer)
                .frame(width: size * 0.34, height: size * 0.34)
                .offset(x: -size * 0.3, y: -size * 0.34)
            Circle()
                .fill(theme.primaryContainer)
                .frame(width: size * 0.34, height: size * 0.34)
                .offset(x: size * 0.3, y: -size * 0.34)
            // Face
            Ellipse()
                .fill(theme.primaryContainer)
                .frame(width: size, height: size * 0.92)
            Ellipse()
                .fill(theme.surfaceContainerLowest)
                .frame(width: size * 0.78, height: size * 0.68)
                .offset(y: size * 0.06)
            // Cheeks
            Ellipse()
                .fill(theme.tertiaryContainer.opacity(0.85))
                .frame(width: size * 0.2, height: size * 0.12)
                .offset(x: -size * 0.3, y: size * 0.14)
            Ellipse()
                .fill(theme.tertiaryContainer.opacity(0.85))
                .frame(width: size * 0.2, height: size * 0.12)
                .offset(x: size * 0.3, y: size * 0.14)
            // Eyes
            Circle()
                .fill(theme.onPrimaryContainer)
                .frame(width: size * 0.09, height: size * 0.11)
                .offset(x: -size * 0.17, y: -size * 0.04)
            Circle()
                .fill(theme.onPrimaryContainer)
                .frame(width: size * 0.09, height: size * 0.11)
                .offset(x: size * 0.17, y: -size * 0.04)
            // Mouth
            Path { path in
                path.addArc(
                    center: CGPoint(x: size / 2, y: size * 0.5),
                    radius: size * 0.13,
                    startAngle: .degrees(25),
                    endAngle: .degrees(155),
                    clockwise: false)
            }
            .stroke(theme.onPrimaryContainer,
                    style: StrokeStyle(lineWidth: max(1.5, size * 0.028), lineCap: .round))
            .frame(width: size, height: size)
        }
        .frame(width: size, height: size)
    }
}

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
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(help)
    }
}

struct IconButtonView: View {
    @Environment(\.rallyTheme) private var theme
    let systemName: String
    var help: String = ""
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(DesignTokens.fontBody)
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: 30, height: 30)
                .background(theme.surfaceContainerHighest.opacity(hovering ? 1 : 0))
                .clipShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(help)
    }
}
