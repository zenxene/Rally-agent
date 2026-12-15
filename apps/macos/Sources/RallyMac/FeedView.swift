import SwiftUI
import AppKit
import SQLite3

// MARK: - Feed (read-only)
//
// The Feed engine lives in the sidecar (src/feed) and owns feed.db;
// this view only reads the same database the Electron shell writes,
// opened SQLITE_OPEN_READONLY so the Swift shell can never corrupt or
// lock out the writer. Reactions / brief edits / manual runs go
// through the sidecar API in Electron; here the surface is reading,
// matching the engine's "Swift does not reimplement the pipeline" rule.
// Path: $RALLY_FEED_DB, else ~/.rally/state/feed.db (the shared state
// directory), else ~/.rally/feed.db.

struct FeedUnitRow: Identifiable, Equatable {
    let id: String
    let title: String
    let kicker: String?
    let bodyMd: String
    let citations: [String]
    let why: String
    let createdAt: String
    let reactions: [String]
}

struct FeedSnapshot: Equatable {
    var brief: String?
    var briefVersion: Int?
    var units: [FeedUnitRow] = []
    var lastRunAt: String?
    var dbPath: String?
    var error: String?
}

enum FeedStoreReader {
    static func candidatePaths() -> [String] {
        if let override = ProcessInfo.processInfo.environment["RALLY_FEED_DB"],
           !override.isEmpty {
            return [override]
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return ["\(home)/.rally/state/feed.db", "\(home)/.rally/feed.db"]
    }

    static func load() -> FeedSnapshot {
        var snapshot = FeedSnapshot()
        guard let path = candidatePaths().first(where: {
            FileManager.default.fileExists(atPath: $0)
        }) else {
            snapshot.error = "还没有 feed.db。先在 Electron 版里打开 Feed 并更新一次，这里就会显示同样的内容。"
            return snapshot
        }
        snapshot.dbPath = path
        var db: OpaquePointer?
        // URI form with mode=ro: fails instead of creating an empty db,
        // and never takes a write lock against the sidecar.
        let uri = "file:\(path)?mode=ro"
        guard sqlite3_open_v2(uri, &db,
                              SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil) == SQLITE_OK,
              let db else {
            snapshot.error = "打不开 feed.db（\(path)）。"
            if let db { sqlite3_close(db) }
            return snapshot
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 2000)

        if let row = query(db, """
            SELECT version, text FROM feed_brief ORDER BY version DESC LIMIT 1
            """).first {
            snapshot.briefVersion = (row["version"] ?? nil).flatMap { Int($0) }
            snapshot.brief = row["text"] ?? nil
        }
        snapshot.lastRunAt = query(db, """
            SELECT MAX(finished_at) AS t FROM feed_runs
            """).first?["t"] ?? nil

        var reactions: [String: [String]] = [:]
        for row in query(db, "SELECT unit_id, kind FROM feed_reactions") {
            if let unitID = row["unit_id"] ?? nil, let kind = row["kind"] ?? nil {
                reactions[unitID, default: []].append(kind)
            }
        }
        snapshot.units = query(db, """
            SELECT id, title, kicker, body_md, citations_json, why, created_at
            FROM feed_units WHERE status = 'published'
            ORDER BY created_at DESC LIMIT 50
            """).compactMap { row -> FeedUnitRow? in
            guard let id = row["id"] ?? nil, let title = row["title"] ?? nil else {
                return nil
            }
            return FeedUnitRow(
                id: id,
                title: title,
                kicker: row["kicker"] ?? nil,
                bodyMd: (row["body_md"] ?? nil) ?? "",
                citations: parseCitations(row["citations_json"] ?? nil),
                why: (row["why"] ?? nil) ?? "",
                createdAt: (row["created_at"] ?? nil) ?? "",
                reactions: reactions[id] ?? [])
        }
        return snapshot
    }

    /// citations_json is a JSON array; entries are URL strings in the
    /// engine store, or {url} objects if the writer ever enriches them.
    private static func parseCitations(_ json: String?) -> [String] {
        guard let json, let data = json.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data),
              let array = parsed as? [Any] else { return [] }
        return array.compactMap { entry in
            if let url = entry as? String { return url }
            if let object = entry as? [String: Any] {
                return object["url"] as? String
            }
            return nil
        }
    }

    private static func query(_ db: OpaquePointer,
                              _ sql: String) -> [[String: String?]] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK,
              let statement else { return [] }
        defer { sqlite3_finalize(statement) }
        var rows: [[String: String?]] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            var row: [String: String?] = [:]
            for index in 0..<sqlite3_column_count(statement) {
                let name = String(cString: sqlite3_column_name(statement, index))
                if sqlite3_column_type(statement, index) == SQLITE_NULL {
                    row[name] = nil
                } else if let text = sqlite3_column_text(statement, index) {
                    row[name] = String(cString: text)
                }
            }
            rows.append(row)
        }
        return rows
    }
}

struct FeedView: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var snapshot = FeedSnapshot()
    @State private var loaded = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DesignTokens.space3) {
                header
                briefCard
                if let error = snapshot.error {
                    Text(error)
                        .font(DesignTokens.fontLabel)
                        .foregroundStyle(theme.onSurfaceVariant)
                        .lineSpacing(4)
                        .padding(.top, DesignTokens.space4)
                } else if loaded && snapshot.units.isEmpty {
                    Text("还没有内容。在 Electron 版里点「立即更新」，或等下一次定时整理。")
                        .font(DesignTokens.fontLabel)
                        .foregroundStyle(theme.onSurfaceVariant)
                        .padding(.top, DesignTokens.space4)
                }
                ForEach(snapshot.units) { unit in
                    unitCard(unit)
                }
            }
            .frame(maxWidth: 620, alignment: .leading)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 20)
            .padding(.top, DesignTokens.space2)
            .padding(.bottom, 96)
        }
        .onAppear { reload() }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: DesignTokens.space2) {
            Text("Feed")
                .font(.system(size: 19, weight: .semibold))
            if let lastRunAt = snapshot.lastRunAt {
                Text("上次更新 \(Self.timeText(lastRunAt))")
                    .font(DesignTokens.fontCaption)
                    .foregroundStyle(theme.onSurfaceVariant)
            }
            Spacer()
            Button {
                reload()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(DesignTokens.fontLabel)
                    .foregroundStyle(theme.onSurfaceVariant)
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(PressMorphButtonStyle(reduceMotion: reduceMotion))
            .help("重新读取 feed.db")
        }
    }

    private var briefCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(snapshot.briefVersion.map { "关注简报 · v\($0)" } ?? "关注简报")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(theme.onSurfaceVariant)
            Text(snapshot.brief ?? "还没有简报。写下你真正关心的主题，Feed 只按这个来筛选。")
                .font(DesignTokens.fontLabel)
                .foregroundStyle(theme.onSurfaceVariant)
                .lineSpacing(4)
                .textSelection(.enabled)
        }
        .padding(DesignTokens.space4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.surfaceContainerLowest.opacity(0.92))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
    }

    private func unitCard(_ unit: FeedUnitRow) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(unit.kicker ?? "Feed")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(theme.onSurfaceVariant)
                Spacer()
                Text(Self.timeText(unit.createdAt))
                    .font(.system(size: 11))
                    .foregroundStyle(theme.onSurfaceVariant)
            }
            Text(unit.title)
                .font(.system(size: 15.5, weight: .semibold))
                .lineSpacing(3)
                .textSelection(.enabled)
            MarkdownText(text: unit.bodyMd, streamID: "feed-\(unit.id)")
            if !unit.why.isEmpty {
                Text("为什么推给你：\(unit.why)")
                    .font(DesignTokens.fontCaption)
                    .foregroundStyle(theme.onSurfaceVariant)
                    .lineSpacing(3)
            }
            if !unit.citations.isEmpty {
                FlowChips(urls: unit.citations)
            }
            if !unit.reactions.isEmpty {
                HStack(spacing: 10) {
                    if unit.reactions.contains("love") {
                        Image(systemName: "heart.fill")
                            .foregroundStyle(theme.primary)
                    }
                    if unit.reactions.contains("dismiss") {
                        Image(systemName: "xmark")
                    }
                    if unit.reactions.contains("discuss") {
                        Image(systemName: "message")
                            .foregroundStyle(theme.primary)
                    }
                }
                .font(DesignTokens.fontCaption)
                .foregroundStyle(theme.onSurfaceVariant)
                .padding(.top, 2)
            }
        }
        .padding(DesignTokens.space4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.surfaceContainerLowest.opacity(0.92))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
    }

    private func reload() {
        // SQLite read is a few ms on a local file; keep it off the
        // main actor anyway so a busy writer never stalls scrolling.
        Task.detached(priority: .userInitiated) {
            let next = FeedStoreReader.load()
            await MainActor.run {
                withAnimation(DesignTokens.motion(DesignTokens.springLayout,
                                                  reduceMotion: reduceMotion)) {
                    snapshot = next
                    loaded = true
                }
            }
        }
    }

    static func timeText(_ value: String) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
        guard let date else { return value }
        let diff = Date().timeIntervalSince(date)
        if diff < 60 { return "刚刚" }
        if diff < 3600 { return "\(Int(diff / 60)) 分钟前" }
        if diff < 86400 { return "\(Int(diff / 3600)) 小时前" }
        let parts = Calendar.current.dateComponents([.month, .day], from: date)
        return "\(parts.month ?? 0) 月 \(parts.day ?? 0) 日"
    }
}

/// Citation chips: hostname labels, click opens the original in the
/// system browser (the embedded browser is a work-surface tab; a
/// read-only view should not hijack the user's current tab).
private struct FlowChips: View {
    @Environment(\.rallyTheme) private var theme
    let urls: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(urls, id: \.self) { url in
                Button {
                    if let target = URL(string: url) {
                        NSWorkspace.shared.open(target)
                    }
                } label: {
                    Text(Self.label(url))
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.onSurfaceVariant)
                        .lineLimit(1)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(theme.surfaceContainerHigh)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .help(url)
            }
        }
        .padding(.top, 2)
    }

    private static func label(_ url: String) -> String {
        URL(string: url)?.host?.replacingOccurrences(of: "www.", with: "") ?? url
    }
}
