import Foundation

struct RallyEvent: Sendable {
    let seq: Int
    let channel: String
    let data: JSONValue
}

enum RallyClientError: LocalizedError {
    case http(Int, String)
    case malformed(String)

    var errorDescription: String? {
        switch self {
        case .http(let status, let message): return "请求失败（\(status)）：\(message)"
        case .malformed(let message): return "响应格式异常：\(message)"
        }
    }
}

/// RPC + event client for one Rally runtime. The same shapes are used by the
/// local sidecar and the cloud runtime, so cloud mode reuses this client with
/// a different base URL and token.
struct RallyClient: Sendable {
    let baseURL: URL
    let token: String
    var session: URLSession = .shared

    func rpc(_ channel: String, args: [JSONValue] = []) async throws -> JSONValue {
        try await post("v1/rpc", body: .object(["channel": .string(channel), "args": .array(args)]))
    }

    func health() async throws -> JSONValue {
        var request = URLRequest(url: baseURL.appendingPathComponent("healthz"))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return try await send(request)
    }

    /// Long-poll one batch of events. Pass the last epoch/seq; an empty epoch
    /// asks the runtime for a full snapshot batch.
    func events(epoch: String, seq: Int, waitMs: Int = 20000) async throws -> (epoch: String, seq: Int, events: [RallyEvent]) {
        let body: JSONValue = .object([
            "epoch": .string(epoch),
            "seq": .number(Double(seq)),
            "waitMs": .number(Double(waitMs)),
        ])
        let result = try await post("v1/events", body: body)
        guard let newEpoch = result["epoch"]?.stringValue,
              case .number(let newSeq)? = result["seq"],
              case .array(let rawEvents)? = result["events"]
        else { throw RallyClientError.malformed("events") }
        let events = rawEvents.compactMap { raw -> RallyEvent? in
            guard case .number(let eventSeq)? = raw["seq"],
                  let channel = raw["channel"]?.stringValue,
                  let data = raw["data"]
            else { return nil }
            return RallyEvent(seq: Int(eventSeq), channel: channel, data: data)
        }
        return (newEpoch, Int(newSeq), events)
    }

    private func post(_ path: String, body: JSONValue) async throws -> JSONValue {
        var request = URLRequest(url: baseURL.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        request.timeoutInterval = 120
        return try await send(request)
    }

    private func send(_ request: URLRequest) async throws -> JSONValue {
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let value = (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .null
        guard (200..<300).contains(status) else {
            throw RallyClientError.http(status, value["error"]?.stringValue ?? "未知错误")
        }
        return value
    }
}
