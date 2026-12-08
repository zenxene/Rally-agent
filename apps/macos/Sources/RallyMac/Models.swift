import Foundation

/// Typed slices of the shared IPC contract used by the M1 interface.
/// Shapes mirror src/shared/ipc.ts and src/shared/task.ts; unknown fields
/// are ignored so protocol additions do not break decoding.
struct ChatLine: Decodable, Identifiable, Equatable {
    let id: String
    let role: String
    let text: String
    let at: Double
    let streaming: Bool
    let taskRef: String?
}

struct ChatHeader: Decodable, Equatable {
    let activity: String?
    let showCompact: Bool
    let showNewConversation: Bool
}

/// Identity of the live main conversation (ChatState.conversation in
/// ipc.ts): minted by chat:newConversation, `at` is epoch milliseconds.
struct ConversationRef: Decodable, Equatable {
    let id: String
    let at: Double
}

struct ChatState: Decodable, Equatable {
    let messages: [ChatLine]
    let header: ChatHeader
    let busy: Bool
    let model: String?
    let notice: String?
    let conversation: ConversationRef?
}

/// One history conversation from the sidecar-only `sessions:list`
/// channel, derived read-only from chat_reset boundaries in the event
/// log plus retained message history. Timestamps are epoch milliseconds.
/// `isCurrent` marks the live conversation; past entries cannot be
/// switched back to (the runtime has no such operation yet).
struct SessionSummary: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    let startedAt: Double
    let updatedAt: Double
    let messageCount: Int
    let isCurrent: Bool
}

/// Terminal session state (src/shared/terminal.ts TerminalState), as
/// returned by terminal:create and pushed in terminal:event state events.
struct TerminalSessionState: Decodable, Identifiable, Equatable {
    let id: String
    let cwd: String
    let shell: String
    let status: String  // starting | running | exited | error
    let exitCode: Int?
    let error: String?
}

struct TaskApproval: Decodable, Equatable {
    let state: String
}

struct TaskReport: Decodable, Equatable {
    let state: String
    let summary: String
    let at: Double
}

struct TaskSummary: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    let status: String
    let statusText: String
    let cwd: String
    let createdAt: Double
    let updatedAt: Double
    // approval is an object in task.ts, not a string; decoding it as
    // String? made the whole board fail whenever a task existed.
    let approval: TaskApproval?
    let note: String?
    let durationMs: Double?
    let lastReport: TaskReport?
    let mode: String?
    let changedFiles: [String]?

    var needsApproval: Bool { approval?.state == "pending" }
}

struct TaskBoard: Decodable, Equatable {
    let tasks: [TaskSummary]
    let active: Int
    let limit: Int
    let autoApprove: Bool
}

extension JSONValue {
    func decoded<T: Decodable>(_ type: T.Type) -> T? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
}

let activityLabels: [String: String] = [
    "thinking": "思考中",
    "querying": "查询中",
    "planning": "制订任务",
    "orchestrating": "编排中",
    "replying": "回复中",
    "compacting": "整理中",
    "tooling": "调用工具",
]
