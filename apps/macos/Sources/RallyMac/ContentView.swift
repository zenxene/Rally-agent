import SwiftUI

/// M1 main interface, replicating the original renderer layout:
/// surfaceContainer backdrop, two rounded-26 panels (ChatPanel +
/// Workstation) split by an 8px draggable divider, MD3 tokens from the
/// pre-generated preset table. The mascot is a static placeholder;
/// MochiMascotSvg animation is scheduled for a later milestone.
struct ContentView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage("rally.seedPreset") private var seedPreset = "mist"
    @AppStorage("rally.themeMode") private var themeMode = "system"

    @State private var ratio: CGFloat = 0.55
    @State private var rightOpen = false
    @State private var dragging = false
    @State private var dragStartX: CGFloat?
    @State private var dragStartRatio: CGFloat = 0.55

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
        GeometryReader { geo in
            VStack(spacing: 0) {
                TitleBarView(rightOpen: $rightOpen, seedPreset: $seedPreset, themeMode: $themeMode)
                HStack(spacing: 0) {
                ChatPanelView(rightOpen: $rightOpen)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(theme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: 26))
                    .overlay(RoundedRectangle(cornerRadius: 26)
                        .stroke(theme.outlineVariant.opacity(0.35), lineWidth: 1))
                    .shadow(color: .black.opacity(0.14), radius: 18, y: 6)

                if rightOpen {
                    divider(totalWidth: geo.size.width)

                    WorkstationView(rightOpen: $rightOpen)
                        .frame(width: max(330, geo.size.width * ratio - 8))
                        .frame(maxHeight: .infinity)
                        .background(theme.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 26))
                        .overlay(RoundedRectangle(cornerRadius: 26)
                            .stroke(theme.outlineVariant.opacity(0.35), lineWidth: 1))
                        .shadow(color: .black.opacity(0.14), radius: 18, y: 6)
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 8)
                .padding(.top, 2)
            }
            .frame(width: geo.size.width, height: geo.size.height)
            .background(theme.surfaceContainer)
            .animation(.spring(response: 0.45, dampingFraction: 0.86), value: rightOpen)
        }
        .environment(\.rallyTheme, theme)
        .foregroundStyle(theme.onSurface)
        .preferredColorScheme(preferredScheme)
        .background {
            Group {
                Button("") { withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) { rightOpen.toggle() } }
                    .keyboardShortcut("b", modifiers: .command)
                Button("") {}
                    .keyboardShortcut("k", modifiers: .command)
                Button("") {}
                    .keyboardShortcut(",", modifiers: .command)
            }
            .opacity(0)
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
        }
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

/// Original TitleBar (h-9): traffic-light inset, search, menu icon group;
/// seed dots on the right are the Swift edition's quick theme switch.
struct TitleBarView: View {
    @Environment(\.rallyTheme) private var theme
    @Binding var rightOpen: Bool
    @Binding var seedPreset: String
    @Binding var themeMode: String

    var body: some View {
        HStack(spacing: 6) {
            Color.clear.frame(width: 76, height: 1)
            RoundIconButton(systemName: "magnifyingglass", help: "搜索 (⌘K)", size: 28) {}
            menu("doc", help: "文件") {
                Button("新建会话") {}
                Button(rightOpen ? "隐藏右侧栏" : "显示右侧栏") {
                    withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) { rightOpen.toggle() }
                }
                Divider()
                Button("命令面板…") {}
            }
            menu("pencil", help: "编辑") {
                Button("撤销") {}.disabled(true)
                Button("重做") {}.disabled(true)
                Divider()
                Button("剪切") {}.disabled(true)
                Button("复制") {}.disabled(true)
                Button("粘贴") {}.disabled(true)
            }
            menu("eye", help: "查看") {
                modeButton("light", "浅色", "sun.max")
                modeButton("dark", "深色", "moon")
                modeButton("system", "跟随系统", "circle.lefthalf.filled")
                Divider()
                Menu("主题种子") {
                    ForEach(seedPresets, id: \.id) { preset in
                        Button {
                            seedPreset = preset.id
                        } label: {
                            Label(preset.name,
                                  systemImage: seedPreset == preset.id ? "checkmark" : "circle.fill")
                        }
                    }
                }
            }
            menu("gearshape", help: "设置") {
                Button("设置…") {}
                Button("外观…") {}
            }
            Spacer()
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
            }
            .padding(.trailing, 12)
        }
        .frame(height: 36)
    }

    private func menu<Content: View>(_ systemName: String, help: String,
                                     @ViewBuilder content: () -> Content) -> some View {
        Menu {
            content()
        } label: {
            Image(systemName: systemName)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: 28, height: 28)
                .background(theme.surfaceContainerHigh.opacity(0.55))
                .clipShape(Circle())
                .overlay(Circle().stroke(theme.outlineVariant.opacity(0.35), lineWidth: 1))
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help(help)
    }

    private func modeButton(_ mode: String, _ title: String, _ icon: String) -> some View {
        Button {
            themeMode = mode
        } label: {
            Label(title, systemImage: themeMode == mode ? "checkmark" : icon)
        }
    }
}

// MARK: - Chat panel

struct ChatPanelView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    @Binding var rightOpen: Bool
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
                    .font(.system(size: 12.5))
                    .foregroundStyle(theme.onWarnContainer)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(theme.warnContainer)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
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
            if sidecar.chatState?.header.showNewConversation ?? true {
                RoundIconButton(systemName: "square.and.pencil", help: "新对话") {}
            } else {
                Color.clear.frame(width: 34, height: 34)
            }
            if sidecar.chatState?.header.showCompact ?? false {
                RoundIconButton(systemName: "wand.and.stars", help: "整理上下文") {}
            }
            Spacer()
            PresenceCapsuleView { rightOpen = true }
            Spacer()
            RoundIconButton(systemName: "magnifyingglass", help: "搜索") {}
            RoundIconButton(systemName: "gearshape", help: "设置") {}
            if !rightOpen {
                RoundIconButton(systemName: "sidebar.right", help: "打开工位", filled: true) {
                    rightOpen = true
                }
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
                        MessageView(message: message)
                            .id(message.id)
                    }
                    Color.clear.frame(height: 8)
                }
                .frame(maxWidth: 760)
                .padding(.horizontal, 24)
                .frame(maxWidth: .infinity)
            }
            .onChange(of: messages.count) { _, _ in
                scrollToBottom(proxy)
            }
            .onChange(of: messages.last?.text) { _, _ in
                scrollToBottom(proxy)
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
                .font(.system(size: 20, weight: .semibold))
                .padding(.top, 20)
            Text("我会规划、拆解，并把工作派发到工位上并行完成。你可以随时在右侧查看每个任务的进展。")
                .font(.system(size: 14))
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
            IconButtonView(systemName: "paperclip", help: "添加附件") {}
            IconButtonView(systemName: "text.quote", help: "引用") {}
            TextField("给 \(sidecar.identityState?["name"]?.stringValue ?? "Rally") 发消息…", text: $draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 14.5))
                .lineLimit(1...6)
                .focused($composerFocused)
                .padding(.vertical, 7)
            if busy {
                Button {
                    Task { await sidecar.stopChat() }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 12, weight: .semibold))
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
                        .font(.system(size: 14, weight: .semibold))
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
        .frame(maxWidth: 760)
        .background(theme.surfaceContainerHigh.opacity(0.94))
        .clipShape(RoundedRectangle(cornerRadius: 26))
        .overlay(
            RoundedRectangle(cornerRadius: 26)
                .stroke(theme.outlineVariant.opacity(0.6), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 14, y: 4)
        .frame(maxWidth: .infinity)
        .onAppear { composerFocused = true }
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
                .font(.system(size: 13))
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(hovering ? theme.surfaceContainerHigh : theme.surfaceContainerLow)
                .clipShape(RoundedRectangle(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16)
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

    var body: some View {
        switch message.role {
        case "user":
            HStack {
                Spacer(minLength: 80)
                Text(message.text)
                    .font(.system(size: 14))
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
                .font(.system(size: 12))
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
                        .font(.system(size: 14))
                        .lineSpacing(5)
                        .textSelection(.enabled)
                case .heading(let level, let s):
                    Text(inline(s))
                        .font(.system(size: level == 1 ? 20 : level == 2 ? 17 : 15,
                                      weight: .semibold))
                        .padding(.top, 4)
                case .bullet(let s):
                    HStack(alignment: .top, spacing: 8) {
                        Circle()
                            .fill(theme.onSurfaceVariant)
                            .frame(width: 5, height: 5)
                            .padding(.top, 7)
                        Text(inline(s))
                            .font(.system(size: 14))
                            .lineSpacing(5)
                            .textSelection(.enabled)
                    }
                case .code(let s):
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(s)
                            .font(.system(size: 12.5, design: .monospaced))
                            .textSelection(.enabled)
                            .padding(12)
                    }
                    .background(theme.surfaceContainer)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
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
        let pending = tasks.filter { $0.approval != nil }.count
        if pending > 0 { return "\(pending) 项待你确认" }
        return sidecar.isRunning ? "待命" : "未连接"
    }

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 8) {
                MascotPlaceholder(size: 26)
                Text(statusText)
                    .font(.system(size: 13, weight: .medium))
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
    @Environment(\.rallyTheme) private var theme
    @Binding var rightOpen: Bool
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
            return task.approval != nil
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
                            .font(.system(size: 19, weight: .semibold))
                        Text("\(tasks.count)")
                            .font(.system(size: 12, weight: .semibold))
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
                        Text(tasks.isEmpty ? "还没有任务" : "没有符合条件的任务")
                            .font(.system(size: 14))
                            .foregroundStyle(theme.onSurfaceVariant)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 32)
                    } else {
                        VStack(spacing: 10) {
                            ForEach(visibleTasks) { task in
                                TaskCardView(task: task)
                            }
                        }
                    }
                }
                .padding(.horizontal, 24)
                .padding(.bottom, 24)
            }
        }
    }

    /// RightPanel 64px header: centered tab capsule bar, collapse at right.
    private var tabHeader: some View {
        ZStack {
            HStack(spacing: 2) {
                tab("wrench.and.screwdriver", "工位", active: true)
                tab("cable.connector", "连接", active: false)
                tab("globe", "浏览器", active: false)
                tab("terminal", "终端", active: false)
            }
            .padding(4)
            .background(theme.surfaceContainerHigh.opacity(0.92))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.4), lineWidth: 1))

            HStack {
                Spacer()
                RoundIconButton(systemName: "sidebar.right", help: "收起右侧栏 (⌘B)", size: 36) {
                    rightOpen = false
                }
            }
            .padding(.horizontal, 12)
        }
        .frame(height: 64)
    }

    private func tab(_ icon: String, _ title: String, active: Bool) -> some View {
        Button {} label: {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .medium))
                Text(title)
                    .font(.system(size: 13, weight: active ? .semibold : .regular))
            }
            .foregroundStyle(active ? theme.onSecondaryContainer : theme.onSurfaceVariant)
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(active ? theme.secondaryContainer : Color.clear)
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
        .help(active ? title : "\(title)（后续里程碑）")
    }

    private var businessCard: some View {
        VStack(spacing: 0) {
            MascotPlaceholder(size: 128)
                .overlay(alignment: .bottomTrailing) {
                    Button {} label: {
                        Image(systemName: "pencil")
                            .font(.system(size: 12, weight: .medium))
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
                .font(.system(size: 36, weight: .semibold))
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
                    .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                Text("\(count)")
                    .font(.system(size: 11, weight: .semibold))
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
                        .font(.system(size: 14.5, weight: .medium))
                        .lineLimit(1)
                    Spacer()
                    Text(task.statusText)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(theme.onSecondaryContainer)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(theme.secondaryContainer)
                        .clipShape(Capsule())
                    if task.approval != nil {
                        Text("待确认")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(theme.onWarnContainer)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(theme.warnContainer)
                            .clipShape(Capsule())
                    }
                }
                if let note = task.note, !note.isEmpty {
                    Text(note)
                        .font(.system(size: 12.5))
                        .foregroundStyle(theme.onSurfaceVariant)
                        .lineLimit(2)
                }
                HStack(spacing: 8) {
                    Text(task.id.uppercased())
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.onSurfaceVariant.opacity(0.75))
                    Text(task.cwd)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.onSurfaceVariant.opacity(0.75))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
        }
        .padding(14)
        .background(theme.surfaceContainerLowest.opacity(0.92))
        .clipShape(RoundedRectangle(cornerRadius: 24))
        .overlay(
            RoundedRectangle(cornerRadius: 24)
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
                .font(.system(size: 14, weight: .medium))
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
                .font(.system(size: 14))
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
