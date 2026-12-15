import XCTest
import SwiftUI
import AppKit
@testable import RallyMac

/// Renders the fixed markdown comparison samples through the real
/// MarkdownText bubble (mist preset, light + dark) and writes PNGs next to
/// the Electron baseline screenshots. The run is opt-in via MD_SCREENSHOT_DIR
/// so ordinary `swift test` runs stay side-effect free.
final class MarkdownScreenshotTests: XCTestCase {

    /// Bubble geometry mirrored from ChatPanel's agent bubble: 640pt wide,
    /// 16pt padding, surfaceContainerLow fill, 6/22 corner radii.
    private struct ScreenshotBubble: View {
        @Environment(\.rallyTheme) private var theme
        let text: String

        var body: some View {
            MarkdownText(text: text)
                .padding(16)
                .frame(width: 640, alignment: .leading)
                .background(theme.surfaceContainerLow)
                .clipShape(UnevenRoundedRectangle(
                    topLeadingRadius: 6, bottomLeadingRadius: 22,
                    bottomTrailingRadius: 22, topTrailingRadius: 22))
        }
    }

    @MainActor
    func testRenderSampleScreenshots() throws {
        guard let outDir = ProcessInfo.processInfo.environment["MD_SCREENSHOT_DIR"],
              let sampleDir = ProcessInfo.processInfo.environment["MD_SAMPLE_DIR"]
        else {
            throw XCTSkip("MD_SCREENSHOT_DIR / MD_SAMPLE_DIR not set")
        }
        try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
        let samples = try FileManager.default.contentsOfDirectory(atPath: sampleDir)
            .filter { $0.hasSuffix(".md") }
            .sorted()
        XCTAssertFalse(samples.isEmpty, "no samples found in \(sampleDir)")

        for file in samples {
            let text = try String(contentsOfFile: sampleDir + "/" + file, encoding: .utf8)
            for dark in [false, true] {
                let name = file.replacingOccurrences(of: ".md", with: "")
                    + (dark ? "-dark" : "-light") + ".png"
                try renderPNG(text: text, dark: dark,
                              to: outDir + "/" + name)
            }
        }
    }

    @MainActor
    private func renderPNG(text: String, dark: Bool, to path: String) throws {
        let theme = RallyTheme.preset("mist", dark: dark)
        // The Electron element screenshot carries the page background in the
        // bubble's rounded corners; --c-app maps to surface-container.
        let root = ZStack(alignment: .topLeading) {
            Color(theme.surfaceContainer)
            ScreenshotBubble(text: text)
        }
        // Without this the renderer would fall back to the default light
        // preset and the dark screenshots would be wrong.
        .environment(\.rallyTheme, theme)
        .frame(width: 640)

        let host = NSHostingView(rootView: root)
        host.frame = NSRect(x: 0, y: 0, width: 640, height: 100)
        host.layoutSubtreeIfNeeded()
        let height = ceil(host.fittingSize.height)
        host.frame = NSRect(x: 0, y: 0, width: 640, height: height)
        host.layoutSubtreeIfNeeded()

        // 1x bitmap regardless of the screen's backing scale, so the PNGs
        // line up pixel-for-pixel with the Electron baseline screenshots.
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: 640,
            pixelsHigh: Int(height),
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0)
        else {
            XCTFail("bitmap allocation failed for \(path)")
            return
        }
        rep.size = NSSize(width: 640, height: height)
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else {
            XCTFail("PNG encoding failed for \(path)")
            return
        }
        try png.write(to: URL(fileURLWithPath: path))
    }
}
