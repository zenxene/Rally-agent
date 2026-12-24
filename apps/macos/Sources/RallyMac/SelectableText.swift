import AppKit
import SwiftUI

/// Read-only selectable text backed by NSTextView. SwiftUI's Text cannot
/// report a text selection on macOS 14, and the floating selection toolbar
/// needs the selected range plus its text, so message prose goes through the
/// real text view. Height is still driven by SwiftUI's layout proposal so it
/// flows inside the existing stacks.
struct SelectableText: NSViewRepresentable {
    let text: String
    var font: NSFont = .systemFont(ofSize: 14)
    var color: NSColor = .labelColor
    var lineSpacing: CGFloat = 0
    /// Shrink to the text's natural width (user bubbles) instead of taking
    /// all the width offered by the parent stack.
    var hugContent: Bool = false
    /// Pre-built rich text from the markdown renderer. When set it wins over
    /// `text`, and `preparedKey` becomes the layout cache key.
    var prepared: NSAttributedString?
    var preparedKey: String?
    /// Link colour for actionable markdown links; nil keeps AppKit's
    /// default link treatment for callers that don't style links.
    var linkColor: NSColor?
    /// Handles link clicks (http(s) URLs from markdown, `footnote:` URLs
    /// from footnote references). Return true when the click was handled.
    var onLinkClick: ((URL) -> Bool)?
    /// Reports the selection text and its bounding rect in this view's
    /// coordinates (top-left origin), or (nil, nil) when it collapses.
    var onSelectionChange: (String?, CGRect?) -> Void = { _, _ in }

    func makeCoordinator() -> Coordinator {
        Coordinator(onSelectionChange)
    }

    func makeNSView(context: Context) -> NSTextView {
        let view = NSTextView()
        view.isEditable = false
        view.isSelectable = true
        view.drawsBackground = false
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        // Width is driven explicitly from sizeThatFits (including the
        // hug-to-content measurement), so the container must not track the
        // view width or the measurement collapses to the current frame.
        view.textContainer?.widthTracksTextView = false
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = false
        view.delegate = context.coordinator
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }

    func updateNSView(_ view: NSTextView, context: Context) {
        context.coordinator.onSelectionChange = onSelectionChange
        context.coordinator.onLinkClick = onLinkClick
        if let linkColor {
            // Markdown links carry their own accent colour and never the
            // baseline's underline (the original only underlines on hover).
            view.linkTextAttributes = [.foregroundColor: linkColor,
                                       .underlineStyle: 0]
        }
        let key = preparedKey ?? styleKey
        let value = context.coordinator.attributed(for: key) { attributedString() }
        if view.textStorage?.isEqual(to: value) != true {
            view.textStorage?.setAttributedString(value)
        }
    }

    /// Identity of the rendered text plus its typography. Changing any of
    /// these invalidates the coordinator's measurement cache.
    private var styleKey: String {
        "\(text)|\(font.fontName)|\(font.pointSize)|\(color.description)|\(lineSpacing)"
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0,
              let container = nsView.textContainer,
              let layout = nsView.layoutManager
        else { return nil }
        // Scrolling asks for the size repeatedly; without this cache every
        // pass re-ran ensureLayout on the whole block, which is what made the
        // message list stutter on long histories.
        if let cached = context.coordinator.measuredSize(for: width) { return cached }
        let key = preparedKey ?? styleKey
        let attributed = context.coordinator.attributed(for: key) { attributedString() }
        guard hugContent else {
            container.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
            layout.ensureLayout(for: container)
            let size = CGSize(width: width, height: ceil(layout.usedRect(for: container).height))
            context.coordinator.store(size: size, for: width)
            return size
        }
        // Measure the natural single-line width from the string itself; the
        // layout manager keeps using the previous wrap width until told to
        // reflow, which made a hug measurement equal to the offered width.
        let natural = attributed.boundingRect(
            with: NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading])
        let finalWidth = min(width, max(ceil(natural.width) + 1, 40))
        container.containerSize = NSSize(width: finalWidth, height: .greatestFiniteMagnitude)
        layout.ensureLayout(for: container)
        let size = CGSize(width: finalWidth, height: ceil(layout.usedRect(for: container).height))
        context.coordinator.store(size: size, for: width)
        return size
    }

    private func attributedString() -> NSAttributedString {
        if let prepared { return prepared }
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = lineSpacing
        return NSAttributedString(string: text, attributes: [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ])
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var onSelectionChange: (String?, CGRect?) -> Void
        var onLinkClick: ((URL) -> Bool)?
        private var styleKey = ""
        private var cachedAttributed: NSAttributedString?
        private var measured: [CGFloat: CGSize] = [:]

        init(_ onSelectionChange: @escaping (String?, CGRect?) -> Void) {
            self.onSelectionChange = onSelectionChange
        }

        /// Reuses the parsed rich text until the content or typography
        /// changes; rebuilding it on every layout pass was pure waste.
        func attributed(for key: String,
                        build: () -> NSAttributedString) -> NSAttributedString {
            if key != styleKey {
                styleKey = key
                cachedAttributed = nil
                measured.removeAll()
            }
            if let cachedAttributed { return cachedAttributed }
            let value = build()
            cachedAttributed = value
            return value
        }

        func measuredSize(for width: CGFloat) -> CGSize? {
            measured[width]
        }

        func store(size: CGSize, for width: CGFloat) {
            measured[width] = size
        }

        /// Markdown link activation: http(s) URLs go to the caller (which
        /// opens the embedded browser) and `footnote:` URLs scroll to the
        /// footnote block. Returning false lets AppKit fall back to its own
        /// default (opening the URL externally).
        func textView(_ textView: NSTextView, clickedOnLink link: Any,
                      at charIndex: Int) -> Bool {
            let url: URL?
            if let value = link as? URL {
                url = value
            } else if let value = link as? String {
                url = URL(string: value)
            } else {
                url = nil
            }
            guard let url, let handler = onLinkClick else { return false }
            return handler(url)
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            let range = view.selectedRange()
            guard range.length > 0 else {
                onSelectionChange(nil, nil)
                return
            }
            let selected = (view.string as NSString).substring(with: range)
            guard !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                onSelectionChange(nil, nil)
                return
            }
            // Glyph bounds come from the layout manager, so no AppKit window
            // or screen conversion is involved: the rect is already in the
            // text view's own flipped coordinates.
            var rect: CGRect?
            if let layout = view.layoutManager, let container = view.textContainer {
                let glyphRange = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
                rect = layout.boundingRect(forGlyphRange: glyphRange, in: container)
            }
            onSelectionChange(selected, rect)
        }
    }
}

/// One selectable text block that reports its selection rect in the named
/// "message" coordinate space, which is what the floating toolbar offsets
/// against. The block's own frame is tracked so the rect is anchored to the
/// text the user actually selected.
struct SelectableBlock: View {
    let text: String
    var font: NSFont = .systemFont(ofSize: 14)
    var color: NSColor = .labelColor
    var lineSpacing: CGFloat = 0
    var hugContent: Bool = false
    var prepared: NSAttributedString?
    var preparedKey: String?
    var linkColor: NSColor?
    var onLinkClick: ((URL) -> Bool)?
    var onSelection: (String?, CGRect?) -> Void = { _, _ in }

    @State private var frame: CGRect = .zero

    var body: some View {
        SelectableText(text: text,
                       font: font,
                       color: color,
                       lineSpacing: lineSpacing,
                       hugContent: hugContent,
                       prepared: prepared,
                       preparedKey: preparedKey,
                       linkColor: linkColor,
                       onLinkClick: onLinkClick,
                       onSelectionChange: { selected, rect in
                           guard let rect else {
                               onSelection(nil, nil)
                               return
                           }
                           onSelection(selected, rect.offsetBy(dx: frame.minX, dy: frame.minY))
                       })
            .background {
                GeometryReader { proxy in
                    let current = proxy.frame(in: .named("message"))
                    Color.clear
                        .onAppear { frame = current }
                        .onChange(of: current) { _, value in frame = value }
                }
            }
    }
}
