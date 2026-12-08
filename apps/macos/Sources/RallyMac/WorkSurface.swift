import SwiftUI

// MARK: - Work surface registry (M1.7, spec §4.2)
//
// Tools register once; the top bar, overview tabs and task cards only
// render/open registered tools, so a new tool needs no layout changes.
// task tabs are multi-open (deduped by taskID); the rest are singletons.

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
                           singleton: true, milestone: "M3"),
        WorkToolDescriptor(id: "browser", title: "浏览器", icon: "globe",
                           singleton: true, milestone: "M4"),
        WorkToolDescriptor(id: "terminal", title: "终端", icon: "terminal",
                           singleton: true, milestone: "M4"),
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
    @Published var activeID: String?

    private let tabsKey = "rally.workTabs"
    private let activeKey = "rally.workActiveTab"

    init() {
        if let data = UserDefaults.standard.data(forKey: tabsKey),
           let restored = try? JSONDecoder().decode([WorkTab].self, from: data) {
            tabs = restored.filter { WorkSurfaceRegistry.tool($0.toolID) != nil }
        }
        activeID = UserDefaults.standard.string(forKey: activeKey)
        if activeID == nil || !tabs.contains(where: { $0.id == activeID }) {
            activeID = tabs.first?.id
        }
    }

    var isOpen: Bool { !tabs.isEmpty }
    var activeTab: WorkTab? { tabs.first { $0.id == activeID } }

    func open(toolID: String, taskID: String? = nil, title: String? = nil) {
        guard let tool = WorkSurfaceRegistry.tool(toolID) else { return }
        if let existing = tabs.first(where: {
            $0.toolID == toolID && (tool.singleton || $0.taskID == taskID)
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
        UserDefaults.standard.set(activeID, forKey: activeKey)
    }
}

// MARK: - Tab container

struct WorkSurfaceView: View {
    @EnvironmentObject private var store: WorkSurfaceStore
    @Environment(\.rallyTheme) private var theme

    var body: some View {
        VStack(spacing: 0) {
            tabBar
            Divider().opacity(0.5)
            if let tab = store.activeTab {
                content(for: tab)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer()
            }
        }
    }

    private var tabBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(store.tabs) { tab in
                    tabChip(tab)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .frame(height: 44)
    }

    private func tabChip(_ tab: WorkTab) -> some View {
        let active = tab.id == store.activeID
        let tool = WorkSurfaceRegistry.tool(tab.toolID)
        return HStack(spacing: 6) {
            Image(systemName: tool?.icon ?? "square.dashed")
                .font(DesignTokens.fontCaption)
            Text(tab.title)
                .font(DesignTokens.fontLabel)
                .lineLimit(1)
                .frame(maxWidth: 140)
            Button {
                store.close(tab.id)
            } label: {
                Image(systemName: "xmark")
                    .font(DesignTokens.fontMicro.weight(.semibold))
                    .frame(width: 16, height: 16)
            }
            .buttonStyle(.plain)
            .help("关闭 tab")
        }
        .foregroundStyle(active ? theme.onSecondaryContainer : theme.onSurfaceVariant)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(active ? theme.secondaryContainer : theme.surfaceContainerHigh.opacity(0.8))
        .clipShape(Capsule())
        .onTapGesture { store.activeID = tab.id }
    }

    @ViewBuilder
    private func content(for tab: WorkTab) -> some View {
        if tab.toolID == "task", let taskID = tab.taskID {
            TaskDetailView(taskID: taskID)
        } else if let tool = WorkSurfaceRegistry.tool(tab.toolID) {
            PlaceholderToolView(tool: tool)
        } else {
            PlaceholderToolView(tool: WorkToolDescriptor(
                id: tab.toolID, title: tab.title, icon: "square.dashed",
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
    @Environment(\.rallyTheme) private var theme
    let taskID: String
    @State private var detail: TaskSummary?

    private var task: TaskSummary? {
        detail ?? sidecar.taskBoard?.tasks.first { $0.id == taskID }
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
            detail = await sidecar.taskDetail(taskID)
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
                        await sidecar.approveTask(task.id)
                        detail = await sidecar.taskDetail(task.id)
                    }
                }
                .buttonStyle(.borderedProminent)
            }
            if ["running", "queued", "pending_approval", "needs_gate", "needs_answer"]
                .contains(task.status) {
                Button("取消任务", role: .destructive) {
                    Task {
                        await sidecar.cancelTask(task.id)
                        detail = await sidecar.taskDetail(task.id)
                    }
                }
                .buttonStyle(.bordered)
            }
            Button("刷新") {
                Task { detail = await sidecar.taskDetail(task.id) }
            }
            .buttonStyle(.bordered)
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

// MARK: - Overview floating card

/// Shown over the conversation surface's top-right while the work surface
/// is open; tapping it closes the work surface and returns to overview.
struct OverviewFloatingCard: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @EnvironmentObject private var store: WorkSurfaceStore
    @Environment(\.rallyTheme) private var theme

    private var tasks: [TaskSummary] { sidecar.taskBoard?.tasks ?? [] }
    private var pending: Int { tasks.filter { $0.needsApproval }.count }
    private var running: Int {
        tasks.filter { $0.status == "running" }.count
    }

    var body: some View {
        Button {
            withAnimation(.spring(response: 0.45, dampingFraction: 0.86)) {
                store.closeAll()
            }
        } label: {
            HStack(spacing: 8) {
                MascotPlaceholder(size: 26)
                VStack(alignment: .leading, spacing: 1) {
                    Text(sidecar.identityState?["name"]?.stringValue ?? "Rally")
                        .font(DesignTokens.fontLabel.weight(.medium))
                        .foregroundStyle(theme.onSurface)
                    Text("任务 \(tasks.count) · 执行中 \(running)")
                        .font(DesignTokens.fontMicro)
                        .foregroundStyle(theme.onSurfaceVariant)
                }
                if pending > 0 {
                    Text("\(pending) 待确认")
                        .font(DesignTokens.fontMicro.weight(.semibold))
                        .foregroundStyle(theme.onWarnContainer)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(theme.warnContainer)
                        .clipShape(Capsule())
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(theme.surfaceContainerHigh.opacity(0.95))
            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
            .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusInner)
                .stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1))
            .shadow(color: .black.opacity(0.14), radius: 10, y: 3)
        }
        .buttonStyle(.plain)
        .help("回到工位概览")
    }
}
