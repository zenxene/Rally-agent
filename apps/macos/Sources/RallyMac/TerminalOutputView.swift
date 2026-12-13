import SwiftUI
import AppKit

/// AppKit-backed terminal output. The old SwiftUI `Text(model.output)`
/// re-laid out up to 200k characters on every chunk; NSTextView keeps the
/// text in a native text storage and we append only the new suffix.
struct TerminalOutputView: NSViewRepresentable {
    let text: String
    let theme: RallyTheme

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder

        let textView = NSTextView()
        textView.isEditable = false
        textView.isSelectable = true
        textView.drawsBackground = false
        textView.isRichText = false
        textView.usesFontPanel = false
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainerInset = NSSize(width: 12, height: 12)
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.lineFragmentPadding = 0
        textView.font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        textView.textColor = NSColor(theme.onSurface)
        scrollView.documentView = textView
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        guard let textView = scrollView.documentView as? NSTextView else { return }
        let color = NSColor(theme.onSurface)
        let font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        if textView.textColor != color { textView.textColor = color }
        if textView.font != font { textView.font = font }

        let previous = context.coordinator.lastText
        if text.hasPrefix(previous) {
            let suffix = String(text.dropFirst(previous.count))
            if !suffix.isEmpty {
                let attributes: [NSAttributedString.Key: Any] = [
                    .font: font,
                    .foregroundColor: color,
                ]
                textView.textStorage?.append(
                    NSAttributedString(string: suffix, attributes: attributes))
            }
        } else if textView.string != text {
            // The 200k tail trim (or a session switch) breaks the prefix;
            // replace once rather than trying to diff.
            textView.string = text
            textView.textColor = color
            textView.font = font
        }
        context.coordinator.lastText = text
        textView.scrollToEndOfDocument(nil)
    }

    final class Coordinator {
        var lastText = ""
    }
}
