import XCTest
import SwiftUI
@testable import RallyMac

/// Unit tests for the pure logic the chat, terminal, browser and theme
/// surfaces depend on. Each group anchors a shipped behaviour:
/// - blank-bubble filtering (ChatLine.hasDisplayableContent)
/// - mascot pose mapping (MascotPose.resolve, mirrors mascot/state.ts)
/// - terminal replay-buffer trimming (TerminalViewModel.trimmedBuffer)
/// - markdown block splitting (MarkdownText.parseBlocks)
/// - address-bar normalisation (BrowserModel.normalise)
/// - RPC payload round-trips (JSONValue + typed ChatLine decoding)
/// - custom seed theme resolution (CustomSeed)
final class RallyMacTests: XCTestCase {

    // MARK: - MascotPose.resolve (mirrors src/renderer/src/mascot/state.ts)

    func testMascotPoseMapsEveryChatActivity() {
        // ACTIVITY_POSES in state.ts, one assertion per activity id.
        XCTAssertEqual(MascotPose.resolve(activity: "thinking"), .thinking)
        XCTAssertEqual(MascotPose.resolve(activity: "replying"), .replying)
        XCTAssertEqual(MascotPose.resolve(activity: "querying"), .searching)
        XCTAssertEqual(MascotPose.resolve(activity: "planning"), .orchestrating)
        XCTAssertEqual(MascotPose.resolve(activity: "orchestrating"), .orchestrating)
        XCTAssertEqual(MascotPose.resolve(activity: "compacting"), .thinking)
        XCTAssertEqual(MascotPose.resolve(activity: "tooling"), .coding)
    }

    func testMascotPosePassesThroughPoseIdsAndDefaultsToIdle() {
        for pose in MascotPose.allCases {
            XCTAssertEqual(MascotPose.resolve(activity: pose.rawValue), pose)
        }
        XCTAssertEqual(MascotPose.resolve(activity: nil), .idle)
        XCTAssertEqual(MascotPose.resolve(activity: "aborted"), .idle)
        XCTAssertEqual(MascotPose.resolve(activity: "nonsense"), .idle)
    }

    func testMascotPosesHaveDistinctRestTransforms() {
        // Static (Reduce Motion / avatar) rendering must still tell the
        // poses apart; idle is the only identity transform.
        let rests = MascotPose.allCases.map(\.rest)
        XCTAssertEqual(Set(rests.map { "\($0.scaleX)/\($0.scaleY)/\($0.rotationDegrees)/\($0.offsetX)/\($0.offsetY)" }).count,
                       MascotPose.allCases.count)
    }

    // MARK: - TerminalViewModel.trimmedBuffer

    @MainActor
    func testTrimmedBufferKeepsShortStreamsUntouched() {
        let text = "\u{1B}[31mred\u{1B}[0m plain\n"
        XCTAssertEqual(TerminalViewModel.trimmedBuffer(text), text)
    }

    @MainActor
    func testTrimmedBufferCutsAtLineBoundary() {
        let line = String(repeating: "x", count: 99) + "\n"
        let text = String(repeating: line, count: 6000)  // 600k chars
        let trimmed = TerminalViewModel.trimmedBuffer(text)
        XCTAssertLessThanOrEqual(trimmed.count,
                                 TerminalViewModel.retainedRawOutputChars)
        XCTAssertTrue(trimmed.hasPrefix("x"))
        XCTAssertTrue(trimmed.hasSuffix("\n"))
    }

    // MARK: - MarkdownStreamStore block splitting

    private func plain(_ inline: [MDInline]) -> String {
        inline.map { node in
            switch node {
            case .text(let s), .code(let s): return s
            case .strong(let c), .emphasis(let c), .strike(let c),
                 .plainLink(let c): return plain(c)
            case .link(let label, _): return plain(label)
            case .image(let alt, _): return alt
            case .footnoteRef(let id): return "[^\(id)]"
            }
        }.joined()
    }

    @MainActor
    func testMarkdownSplitsHeadingsListsCodeAndParagraphs() {
        let blocks = MarkdownStreamStore.blocks(for: """
        # Title
        ## Sub
        ### Deep
        - first
        * second
        some paragraph
        """, key: nil)

        guard case .heading(1, let h1) = blocks[0],
              case .heading(2, _) = blocks[1],
              case .heading(3, _) = blocks[2],
              case .list(let list) = blocks[3],
              case .paragraph(let paragraph) = blocks[4]
        else {
            return XCTFail("unexpected block order: \(blocks)")
        }
        XCTAssertEqual(plain(h1), "Title")
        XCTAssertEqual(list.items.count, 2)
        XCTAssertEqual(plain(paragraph), "some paragraph")
        XCTAssertEqual(blocks.count, 5)
    }

    @MainActor
    func testMarkdownKeepsFencedCodeAndClosesUnterminatedFence() {
        let closed = MarkdownStreamStore.blocks(for: """
        ```swift
        let x = 1
        ```
        after
        """, key: nil)
        guard case .code(let language, let body) = closed[0],
              case .paragraph = closed[1]
        else {
            return XCTFail("unexpected closed-fence blocks: \(closed)")
        }
        XCTAssertEqual(language, "swift")
        XCTAssertEqual(body, "let x = 1")

        let unterminated = MarkdownStreamStore.blocks(for: "```\nhalf open", key: nil)
        XCTAssertEqual(unterminated.count, 1)
        guard case .code(nil, let half) = unterminated[0] else {
            return XCTFail("unterminated fence lost its code: \(unterminated)")
        }
        XCTAssertEqual(half, "half open")
    }

    // MARK: - ChatLine.hasDisplayableContent

    private func line(text: String,
                      blocks: [AssistantBlock]? = nil,
                      toolCalls: [ToolCall]? = nil) -> ChatLine {
        ChatLine(id: "m1", role: "assistant", text: text, at: 0,
                 streaming: false, taskRef: nil, blocks: blocks, toolCalls: toolCalls)
    }

    func testHasDisplayableContentFiltersEmptyShellMessages() {
        // No text, no blocks: the blank bubble this filter exists to remove.
        XCTAssertFalse(line(text: "").hasDisplayableContent)
        XCTAssertFalse(line(text: "   \n ").hasDisplayableContent)
        XCTAssertTrue(line(text: "hello").hasDisplayableContent)
    }

    func testHasDisplayableContentAcceptsRenderableBlocksOnly() {
        let thinking = [AssistantBlock(type: "thinking", text: "hmm", toolCallId: nil)]
        XCTAssertTrue(line(text: "", blocks: thinking).hasDisplayableContent)

        let blankThinking = [AssistantBlock(type: "thinking", text: "  ", toolCallId: nil)]
        XCTAssertFalse(line(text: "", blocks: blankThinking).hasDisplayableContent)

        // A tool block only renders when its call id resolves.
        let call = ToolCall(id: "c1", name: "read", input: "{}",
                            status: "ok", startedAt: 0, endedAt: 1, output: nil)
        let tool = [AssistantBlock(type: "tool", text: nil, toolCallId: "c1")]
        XCTAssertTrue(line(text: "", blocks: tool, toolCalls: [call]).hasDisplayableContent)

        let orphanTool = [AssistantBlock(type: "tool", text: nil, toolCallId: "gone")]
        XCTAssertFalse(line(text: "", blocks: orphanTool, toolCalls: [call]).hasDisplayableContent)
    }

    // MARK: - BrowserModel.normalise

    @MainActor
    func testNormaliseAcceptsURLsLocalServicesBareDomainsAndSearch() {
        XCTAssertEqual(BrowserModel.normalise("https://example.com/a"),
                       URL(string: "https://example.com/a"))
        XCTAssertEqual(BrowserModel.normalise("localhost:3000"),
                       URL(string: "http://localhost:3000"))
        XCTAssertEqual(BrowserModel.normalise("127.0.0.1:8080"),
                       URL(string: "http://127.0.0.1:8080"))
        XCTAssertEqual(BrowserModel.normalise("example.com"),
                       URL(string: "https://example.com"))
        // Anything else is a web search, percent-encoded.
        XCTAssertEqual(BrowserModel.normalise("hello world"),
                       URL(string: "https://www.bing.com/search?q=hello%20world"))
        XCTAssertNil(BrowserModel.normalise(""))
        XCTAssertNil(BrowserModel.normalise("   "))
    }

    // MARK: - JSONValue round-trip and typed decoding

    func testJSONValueRoundTripPreservesStructure() throws {
        let value: JSONValue = .object([
            "s": .string("x"),
            "n": .number(42),
            "b": .bool(true),
            "nil": .null,
            "a": .array([.number(1), .string("two"), .bool(false)]),
            "o": .object(["nested": .string("deep")]),
        ])
        let data = try JSONEncoder().encode(value)
        let back = try JSONDecoder().decode(JSONValue.self, from: data)
        XCTAssertEqual(back, value)
        XCTAssertEqual(back["s"]?.stringValue, "x")
        guard case .array(let items)? = back["a"] else {
            return XCTFail("array branch lost: \(back)")
        }
        XCTAssertEqual(items[1].stringValue, "two")
        XCTAssertEqual(back["missing"], nil)
    }

    func testJSONValueDecodesTypedChatLineContract() throws {
        // The sidecar payload shape from src/shared/ipc.ts, including the
        // optional blocks/toolCalls fields whose loss caused blank bubbles.
        let raw = """
        {"id":"m1","role":"assistant","text":"hi","at":1718000000000,
         "streaming":false,
         "blocks":[{"type":"text","text":"hi"},{"type":"tool","toolCallId":"c1"}],
         "toolCalls":[{"id":"c1","name":"grep","input":"{}","status":"ok",
                       "startedAt":1,"endedAt":2,"output":"done"}]}
        """
        let value = try JSONDecoder().decode(
            JSONValue.self, from: Data(raw.utf8))
        let line = try XCTUnwrap(value.decoded(ChatLine.self))
        XCTAssertEqual(line.id, "m1")
        XCTAssertEqual(line.blocks?.count, 2)
        XCTAssertEqual(line.toolCalls?.first?.name, "grep")
        XCTAssertEqual(line.taskRef, nil)
        XCTAssertTrue(line.hasDisplayableContent)
    }

    // MARK: - CustomSeed

    func testCustomSeedValidationRejectsMalformedHex() {
        XCTAssertTrue(CustomSeed.isValid("#33658E"))
        XCTAssertTrue(CustomSeed.isValid("#000000"))
        XCTAssertFalse(CustomSeed.isValid("33658E"))   // missing #
        XCTAssertFalse(CustomSeed.isValid("#33658"))   // too short
        XCTAssertFalse(CustomSeed.isValid("#33658E0")) // too long
        XCTAssertFalse(CustomSeed.isValid("#zzzzzz"))  // non-hex digits
    }

    func testResolvedThemeFallsBackToPresetOnInvalidSeed() {
        // Invalid custom hex and unknown preset ids both land on mist, so a
        // bad stored value can never blank the whole theme table.
        XCTAssertEqual(
            CustomSeed.resolvedTheme(presetID: "custom", customHex: "nope", dark: false),
            RallyTheme.preset("mist", dark: false))
        XCTAssertEqual(
            RallyTheme.preset("does-not-exist", dark: true),
            RallyTheme.preset("mist", dark: true))
    }

    func testCustomThemePinsSeedHexAsPrimaryContainer() {
        let theme = try? XCTUnwrap(
            CustomSeed.theme(customHex: "#FF0000", dark: false))
        XCTAssertEqual(theme?.primaryContainer, Color(hex: "#FF0000"))
        XCTAssertNil(CustomSeed.theme(customHex: "garbage", dark: false))
    }

    func testCustomThemeKeepsPrimaryContainerTextReadable() throws {
        // These are the exact seeds that failed the audit at 1.01:1,
        // 1.36:1 and 2.94:1 with the old tinted foreground.
        for hex in ["#00FF00", "#FFFFFF", "#FF0000", "#000000", "#33658E"] {
            let theme = try XCTUnwrap(CustomSeed.theme(customHex: hex, dark: false))
            let ratio = CustomSeed.contrastRatio(theme.onPrimaryContainer,
                                                 on: theme.primaryContainer)
            XCTAssertGreaterThanOrEqual(
                ratio, 4.5,
                "\(hex) primaryContainer contrast is \(ratio):1")
        }
    }

    func testCustomThemeKeepsPrimaryButtonTextReadable() throws {
        for hex in ["#00FF00", "#FFFFFF", "#FF0000", "#000000"] {
            let theme = try XCTUnwrap(CustomSeed.theme(customHex: hex, dark: true))
            let ratio = CustomSeed.contrastRatio(theme.onPrimary, on: theme.primary)
            XCTAssertGreaterThanOrEqual(
                ratio, 4.5,
                "\(hex) primary button contrast is \(ratio):1")
        }
    }

    // MARK: - Window and polling policy

    func testWindowMetricsKeepThreeColumnMinimum() {
        XCTAssertEqual(WindowMetrics.defaultWidth, 1280)
        XCTAssertEqual(WindowMetrics.defaultHeight, 820)
        XCTAssertGreaterThanOrEqual(WindowMetrics.minWidth, 1080)
        XCTAssertGreaterThanOrEqual(WindowMetrics.minHeight, 680)
        XCTAssertLessThan(WindowMetrics.trafficLightReserveFullScreen,
                          WindowMetrics.trafficLightReserve)
    }

    func testConnectionsPollOnlyWhenVisibleAndForeground() {
        XCTAssertTrue(ConnectionsPolling.shouldPoll(isActive: true,
                                                    sceneActive: true))
        XCTAssertFalse(ConnectionsPolling.shouldPoll(isActive: false,
                                                     sceneActive: true))
        XCTAssertFalse(ConnectionsPolling.shouldPoll(isActive: true,
                                                     sceneActive: false))
        XCTAssertFalse(ConnectionsPolling.shouldPoll(isActive: false,
                                                     sceneActive: false))
    }
}
