import SwiftUI

// MARK: - Work surface registry
//
// Tools register once; the capsule tab bar and task cards only
// render/open registered tools, so a new tool needs no layout changes.
// Task tabs are multi-open (deduped by taskID); the rest are singletons.
// The workstation overview is the permanent first capsule tab and is
// represented by activeID == nil (it can never be closed).

protocol WorkSurfaceTool {
    var id: String { get }
    var title: String { get }
    var icon: String { get }
    var singleton: Bool { get }
}

struct WorkToolDescriptor: WorkSurfaceTool, Identifiable {
    let id: String
    let title: String
    let icon: String
    let singleton: Bool
    /// Milestone that turns the placeholder body into the real tool.
    let milestone: String
}

enum WorkSurfaceRegistry {
    static let tools: [WorkToolDescriptor] = [
        WorkToolDescriptor(id: "task", title: "任务", icon: "checklist",
                           singleton: false, milestone: ""),
        WorkToolDescriptor(id: "connections", title: "连接", icon: "cable.connector",
                           singleton: true, milestone: ""),
        WorkToolDescriptor(id: "feed", title: "Feed", icon: "newspaper",
                           singleton: true, milestone: ""),
        WorkToolDescriptor(id: "browser", title: "浏览器", icon: "globe",
                           singleton: true, milestone: ""),
        WorkToolDescriptor(id: "terminal", title: "终端", icon: "terminal",
                           singleton: true, milestone: ""),
    ]

    static func tool(_ id: String) -> WorkToolDescriptor? {
        tools.first { $0.id == id }
    }
}

struct WorkTab: Codable, Identifiable, Equatable {
    var id: String
    var toolID: String
    var taskID: String?
    var title: String
}

@MainActor
final class WorkSurfaceStore: ObservableObject {
    @Published private(set) var tabs: [WorkTab] = []
    /// nil means the workstation overview capsule tab is active.
    @Published var activeID: String?
    /// URL a message link asked the embedded browser to load. Set after
    /// `open(toolID: "browser")`; the browser view consumes it on appear
    /// or on change, whichever comes first.
    @Published var pendingURL: URL?

    private let tabsKey = "rally.workTabs"
    private let activeKey = "rally.workActiveTab"

    init() {
        if let data = UserDefaults.standard.data(forKey: tabsKey),
           let restored = try? JSONDecoder().decode([WorkTab].self, from: data) {
            tabs = restored.filter { WorkSurfaceRegistry.tool($0.toolID) != nil }
        }
        let restoredActive = UserDefaults.standard.string(forKey: activeKey)
        activeID = tabs.contains(where: { $0.id == restoredActive })
            ? restoredActive : nil
    }

    /// True while a tool/task tab (not the overview) is showing.
    var isOpen: Bool { activeID != nil }
    var activeTab: WorkTab? { tabs.first { $0.id == activeID } }

    func open(toolID: String, taskID: String? = nil, title: String? = nil) {
        guard let tool = WorkSurfaceRegistry.tool(toolID) else { return }
        if let existing = tabs.first(where: {
            $0.toolID == toolID && $0.taskID == taskID
                && (tool.singleton || taskID != nil)
        }) {
            activeID = existing.id
            persist()
            return
        }
        let tab = WorkTab(id: UUID().uuidString, toolID: toolID,
                          taskID: taskID, title: title ?? tool.title)
        tabs.append(tab)
        activeID = tab.id
        persist()
    }

    func openTask(_ task: TaskSummary) {
        open(toolID: "task", taskID: task.id, title: task.title)
    }

    func showOverview() {
        activeID = nil
        persist()
    }

    func activate(_ id: String?) {
        activeID = id
        persist()
    }

    func close(_ id: String) {
        tabs.removeAll { $0.id == id }
        if activeID == id { activeID = tabs.last?.id }
        persist()
    }

    func closeAll() {
        tabs = []
        activeID = nil
        persist()
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(tabs) {
            UserDefaults.standard.set(data, forKey: tabsKey)
        }
        if let activeID {
            UserDefaults.standard.set(activeID, forKey: activeKey)
        } else {
            UserDefaults.standard.removeObject(forKey: activeKey)
        }
    }
}

// MARK: - Capsule tab container (P0)
//
// Original form: a 64pt row holding one full-round capsule bar
// (surface-container-high 92%); tabs are 30pt, the active background
// is secondary-container sliding with matchedGeometryEffect + the
// JELLY spring. First tab is the workstation (mascot + 工位, not
// closable); "+" opens the launcher menu (tools + recent tasks).
// All tab contents stay mounted (opacity/hit-testing toggled) so the
// browser page and scroll positions survive tab switches, as in the
// original keep-alive behaviour.

struct WorkSurfaceView<Overview: View>: View {
    @EnvironmentObject private var store: WorkSurfaceStore
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var capsuleNamespace
    @ViewBuilder var overview: () -> Overview

    private var recentTasks: [TaskSummary] {
        Array((sidecar.taskBoard?.tasks ?? [])
            .sorted { $0.updatedAt > $1.updatedAt }.prefix(3))
    }

    var body: some View {
        VStack(spacing: 0) {
            capsuleBar
            ZStack {
                overview()
                    .opacity(store.activeID == nil ? 1 : 0)
                    .allowsHitTesting(store.activeID == nil)
                    .accessibilityHidden(store.activeID != nil)
                ForEach(store.tabs) { tab in
                    content(for: tab)
                        .opacity(tab.id == store.activeID ? 1 : 0)
                        .allowsHitTesting(tab.id == store.activeID)
                        .accessibilityHidden(tab.id != store.activeID)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var capsuleBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 2) {
                overviewTab
                ForEach(store.tabs) { tab in
                    toolTab(tab)
                }
                launcherMenu
            }
            .padding(4)
            .background(theme.surfaceContainerHigh.opacity(0.92))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.35), lineWidth: 1))
            .padding(.horizontal, 14)
            // Fill the header band so the capsule centres vertically in it;
            // a horizontal ScrollView otherwise pins its content to the top,
            // which left these tabs a few points above the chat capsule.
            .frame(height: DesignTokens.panelHeaderHeight)
        }
        .frame(height: DesignTokens.panelHeaderHeight)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var overviewTab: some View {
        let active = store.activeID == nil
        return Button {
            withAnimation(DesignTokens.motion(DesignTokens.springJelly,
                                              reduceMotion: reduceMotion)) {
                store.showOverview()
            }
        } label: {
            HStack(spacing: 6) {
                MascotImage(size: 20, showStatus: false)
                Text("工位")
                    .font(DesignTokens.fontLabel.weight(active ? .semibold : .regular))
            }
            .foregroundStyle(active ? theme.onSecondaryContainer
                                    : theme.onSurfaceVariant)
            .padding(.horizontal, 12)
            .frame(height: DesignTokens.capsuleTabHeight)
            .background {
                if active {
                    Capsule().fill(theme.secondaryContainer)
                        .matchedGeometryEffect(id: "capsuleActive",
                                               in: capsuleNamespace)
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
        .help("工位概览")
    }

    private func toolTab(_ tab: WorkTab) -> some View {
        let active = tab.id == store.activeID
        let tool = WorkSurfaceRegistry.tool(tab.toolID)
        return HStack(spacing: 5) {
            Image(systemName: tool?.icon ?? "square.dashed")
                .font(DesignTokens.fontCaption)
            Text(tab.title)
                .font(DesignTokens.fontLabel.weight(active ? .semibold : .regular))
                .lineLimit(1)
                .frame(maxWidth: 130)
            Button {
                withAnimation(DesignTokens.motion(DesignTokens.springLayout,
                                                  reduceMotion: reduceMotion)) {
                    store.close(tab.id)
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .frame(width: 16, height: 16)
                    .background(theme.onSurfaceVariant.opacity(active ? 0.16 : 0.10))
                    .clipShape(Circle())
            }
            .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
            .help("关闭 tab")
        }
        .foregroundStyle(active ? theme.onSecondaryContainer
                                : theme.onSurfaceVariant)
        .padding(.leading, 12)
        .padding(.trailing, 7)
        .frame(height: DesignTokens.capsuleTabHeight)
        .background {
            if active {
                Capsule().fill(theme.secondaryContainer)
                    .matchedGeometryEffect(id: "capsuleActive",
                                           in: capsuleNamespace)
            }
        }
        .contentShape(Capsule())
        .onTapGesture {
            withAnimation(DesignTokens.motion(DesignTokens.springJelly,
                                              reduceMotion: reduceMotion)) {
                store.activate(tab.id)
            }
        }
        .help(tab.title)
    }

    private var launcherMenu: some View {
        Menu {
            ForEach(WorkSurfaceRegistry.tools.filter { $0.id != "task" }) { tool in
                Button {
                    withAnimation(DesignTokens.motion(DesignTokens.springLayout,
                                                      reduceMotion: reduceMotion)) {
                        store.open(toolID: tool.id)
                    }
                } label: {
                    Label(tool.title, systemImage: tool.icon)
                }
            }
            if !recentTasks.isEmpty {
                Divider()
                Section("最近任务") {
                    ForEach(recentTasks) { task in
                        Button {
                            withAnimation(DesignTokens.motion(
                                DesignTokens.springLayout,
                                reduceMotion: reduceMotion)) {
                                store.openTask(task)
                            }
                        } label: {
                            Label(task.title, systemImage: "checklist")
                        }
                    }
                }
            }
        } label: {
            Image(systemName: "plus")
                .font(DesignTokens.fontLabel.weight(.semibold))
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: DesignTokens.capsuleTabHeight,
                       height: DesignTokens.capsuleTabHeight)
                .contentShape(Circle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("打开连接、Feed、浏览器、终端或最近任务")
    }

    @ViewBuilder
    private func content(for tab: WorkTab) -> some View {
        switch tab.toolID {
        case "task":
            if let taskID = tab.taskID {
                TaskDetailView(taskID: taskID)
            } else {
                PlaceholderToolView(tool: WorkSurfaceRegistry.tool("task")!)
            }
        case "connections":
            ConnectionsView(isActive: store.activeID == tab.id)
        case "feed":
            FeedView()
        case "browser":
            BrowserView()
        case "terminal":
            // Tab id is the terminal session id (stable across tab
            // switches, unique per tab); a task-scoped terminal tab
            // carries its taskID so the shell opens in the task cwd.
            TerminalView(sidecar: sidecar, id: tab.id, taskId: tab.taskID)
        default:
            PlaceholderToolView(tool: WorkSurfaceRegistry.tool(tab.toolID)
                ?? WorkToolDescriptor(id: tab.toolID, title: tab.title,
                                      icon: "square.dashed",
                                      singleton: true, milestone: ""))
        }
    }
}

struct PlaceholderToolView: View {
    @Environment(\.rallyTheme) private var theme
    let tool: WorkToolDescriptor

    var body: some View {
        VStack(spacing: DesignTokens.space3) {
            Image(systemName: tool.icon)
                .font(.system(size: 36))
                .foregroundStyle(theme.onSurfaceVariant)
            Text(tool.title)
                .font(DesignTokens.fontTitle)
            Text(tool.milestone.isEmpty
                 ? "此工具尚未接入"
                 : "\(tool.title)将在 \(tool.milestone) 接入，tab 已可正常打开与关闭")
                .font(DesignTokens.fontBody)
                .foregroundStyle(theme.onSurfaceVariant)
                .multilineTextAlignment(.center)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Task detail

struct TaskDetailView: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @EnvironmentObject private var workStore: WorkSurfaceStore
    @Environment(\.rallyTheme) private var theme
    let taskID: String
    @State private var detail: TaskSummary?
    @State private var actionError: String?
    /// Reason the last tasks:detail call failed; shown instead of an
    /// endless loading spinner (nil + detailMissing false = still loading).
    @State private var detailError: String?
    /// True when the runtime answered 404: the task is gone, not slow.
    @State private var detailMissing = false
    @State private var confirmCancel = false

    /// The live board wins over the snapshot loaded on open. Using the
    /// snapshot first meant every later change (cancel, approval, finish)
    /// kept rendering the stale copy, so actions looked like they did
    /// nothing even when the runtime had applied them.
    private var task: TaskSummary? {
        sidecar.taskBoard?.tasks.first { $0.id == taskID } ?? detail
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let task {
                    header(task)
                    if let report = task.lastReport {
                        section("最近进展") {
                            Text(report.summary)
                                .font(DesignTokens.fontBody)
                                .lineSpacing(4)
                                .textSelection(.enabled)
                            Text("\(report.state) · \(timeText(report.at))")
                                .font(DesignTokens.fontCaption)
                                .foregroundStyle(theme.onSurfaceVariant)
                        }
                    }
                    if let note = task.note, !note.isEmpty {
                        section("备注") {
                            Text(note)
                                .font(DesignTokens.fontBody)
                                .lineSpacing(4)
                                .textSelection(.enabled)
                        }
                    }
                    section("详情") {
                        detailRow("状态", task.statusText)
                        detailRow("工作目录", task.cwd)
                        detailRow("创建", timeText(task.createdAt))
                        detailRow("更新", timeText(task.updatedAt))
                        if let duration = task.durationMs {
                            detailRow("耗时", durationText(duration))
                        }
                        if let mode = task.mode {
                            detailRow("模式", mode)
                        }
                        if let files = task.changedFiles, !files.isEmpty {
                            detailRow("改动文件", files.joined(separator: "\n"))
                        }
                    }
                    actions(task)
                    if let actionError {
                        Text(actionError)
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.error)
                            .lineSpacing(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else if detailMissing {
                    VStack(spacing: DesignTokens.space3) {
                        Image(systemName: "questionmark.circle")
                            .font(.system(size: 28))
                            .foregroundStyle(theme.onSurfaceVariant)
                        Text("任务不存在或已删除")
                            .font(DesignTokens.fontBody.weight(.medium))
                        Text("这个任务已经不在运行时里，可以从上方标签栏关闭此页。")
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 60)
                } else if let detailError {
                    VStack(spacing: DesignTokens.space3) {
                        Text("任务详情加载失败")
                            .font(DesignTokens.fontBody.weight(.medium))
                            .foregroundStyle(theme.error)
                        Text(detailError)
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.onSurfaceVariant)
                            .multilineTextAlignment(.center)
                        Button("重试") {
                            Task { await loadDetail() }
                        }
                        .buttonStyle(.bordered)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 60)
                } else {
                    VStack(spacing: DesignTokens.space3) {
                        ProgressView()
                        Text("正在加载任务…")
                            .font(DesignTokens.fontBody)
                            .foregroundStyle(theme.onSurfaceVariant)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 60)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task(id: taskID) {
            await loadDetail()
        }
        .confirmationDialog("取消任务？", isPresented: $confirmCancel,
                            titleVisibility: .visible) {
            Button("取消任务", role: .destructive) {
                Task {
                    actionError = nil
                    await sidecar.cancelTask(taskID)
                    actionError = sidecar.lastError
                    await loadDetail()
                }
            }
            Button("保留任务", role: .cancel) {}
        } message: {
            Text("运行中的任务会停止，已经产生的结果会保留；这个操作不可撤销。")
        }
    }

    /// Fetches tasks:detail and records which of the three outcomes it
    /// was: found (rendered), notFound (404, task gone) or failed (show
    /// the reason and offer a retry).
    private func loadDetail() async {
        detailError = nil
        detailMissing = false
        switch await sidecar.taskDetail(taskID) {
        case .found(let task):
            detail = task
        case .notFound:
            detailMissing = true
        case .failed(let message):
            detailError = message
        }
    }

    private func header(_ task: TaskSummary) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                CritterView(seed: task.id, size: 40)
                Text(task.title)
                    .font(DesignTokens.fontTitle)
                    .lineLimit(2)
            }
            HStack(spacing: 8) {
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
                Text(task.id.uppercased())
                    .font(DesignTokens.fontMonoMicro)
                    .foregroundStyle(theme.onSurfaceVariant.opacity(0.75))
            }
        }
    }

    @ViewBuilder
    private func actions(_ task: TaskSummary) -> some View {
        HStack(spacing: 10) {
            if task.needsApproval {
                Button("批准执行") {
                    Task {
                        actionError = nil
                        await sidecar.approveTask(task.id)
                        actionError = sidecar.lastError
                        await loadDetail()
                    }
                }
                .buttonStyle(.borderedProminent)
            }
            if ["running", "queued", "pending_approval", "needs_gate", "needs_answer"]
                .contains(task.status) {
                Button("取消任务", role: .destructive) {
                    confirmCancel = true
                }
                .buttonStyle(.bordered)
            }
            Button("刷新") {
                Task { await loadDetail() }
            }
            .buttonStyle(.bordered)
            Button("在终端打开") {
                workStore.open(toolID: "terminal", taskID: task.id,
                               title: "终端 \(task.id)")
            }
            .buttonStyle(.bordered)
            .help("在任务工作目录打开终端")
        }
    }

    private func section<Content: View>(_ title: String,
                                        @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(DesignTokens.fontCaption.weight(.semibold))
                .foregroundStyle(theme.onSurfaceVariant)
            content()
        }
    }

    private func detailRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(label)
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant)
                .frame(width: 64, alignment: .leading)
            Text(value)
                .font(DesignTokens.fontCaptionPlus)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func timeText(_ ms: Double) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000)
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH:mm"
        return formatter.string(from: date)
    }

    private func durationText(_ ms: Double) -> String {
        let seconds = Int(ms / 1000)
        if seconds < 60 { return "\(seconds) 秒" }
        return "\(seconds / 60) 分 \(seconds % 60) 秒"
    }
}

