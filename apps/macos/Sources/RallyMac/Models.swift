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
    /// Displayable provider content (src/shared/conversation.ts
    /// AssistantBlock): text, thinking and tool blocks interleaved in the
    /// order the model produced them. Absent on user/system lines.
    let blocks: [AssistantBlock]?
    /// Tool invocations referenced by `.tool` blocks (src/shared/tools.ts).
    let toolCalls: [ToolCall]?
}

struct AssistantBlock: Decodable, Equatable {
    let type: String  // text | thinking | tool
    let text: String?
    let toolCallId: String?
}

struct ToolCall: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let input: String
    let status: String  // running | ok | error | interrupted
    let startedAt: Double
    let endedAt: Double?
    let output: String?
}

extension ChatLine {
    /// Whether this line has anything the chat surface can draw. The runtime
    /// emits assistant turns that only carry thinking/tool blocks (no prose)
    /// between tool rounds; those render as process rows. A line with neither
    /// text nor a renderable block is invisible, so it is filtered out
    /// instead of leaving an empty bubble.
    var hasDisplayableContent: Bool {
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        let callIds = Set((toolCalls ?? []).map(\.id))
        for block in blocks ?? [] {
            switch block.type {
            case "text", "thinking":
                if !(block.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
            case "tool":
                if let id = block.toolCallId, callIds.contains(id) { return true }
            default:
                break
            }
        }
        return false
    }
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

// MARK: - Models (src/shared/models.ts)

/// One selectable model (`ModelSummary`), already validated by the
/// runtime; the picker groups these by provider display name.
struct ModelSummary: Decodable, Identifiable, Equatable {
    let provider: String
    let providerName: String
    let id: String
    let name: String
    let reasoning: Bool
    let thinkingLevels: [String]
}

/// Current main-session choice (`ActiveSelection`).
struct ModelSelection: Decodable, Equatable {
    let provider: String
    let model: String
    let thinkingLevel: String?
}

/// The subset of `ModelsState` the top-bar picker needs. Provider API
/// keys, file paths and config errors stay in the runtime and settings.
struct ModelsState: Decodable, Equatable {
    let available: [ModelSummary]
    let active: ModelSelection?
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

/// Result of `tasks:detail`. The runtime answers a missing task with
/// HTTP 404 "任务不存在或已删除" and any other failure with 400, so the
/// detail view can separate "task gone" from "runtime unreachable"
/// instead of spinning forever on both.
enum TaskDetailResult {
    case found(TaskSummary)
    case notFound
    case failed(String)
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
