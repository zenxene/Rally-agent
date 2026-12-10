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
    /// Assistant prose keeps inline markdown (bold, code spans, links).
    var parseInlineMarkdown: Bool = false
    /// Shrink to the text's natural width (user bubbles) instead of taking
    /// all the width offered by the parent stack.
    var hugContent: Bool = false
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
        let value = context.coordinator.attributed(for: styleKey) { attributedString() }
        if view.textStorage?.isEqual(to: value) != true {
            view.textStorage?.setAttributedString(value)
        }
    }

    /// Identity of the rendered text plus its typography. Changing any of
    /// these invalidates the coordinator's measurement cache.
    private var styleKey: String {
        "\(text)|\(font.fontName)|\(font.pointSize)|\(color.description)|\(lineSpacing)|\(parseInlineMarkdown)"
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0,
              let container = nsView.textContainer,
              let layout = nsView.layoutManager
        else { return nil }
        // Scrolling asks for the size repeatedly; without this cache every
        // pass re-ran ensureLayout on the whole block, which is what made
        // the message list stutter on long histories.
        if let cached = context.coordinator.measuredSize(for: width) { return cached }
        let attributed = context.coordinator.attributed(for: styleKey) { attributedString() }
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
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = lineSpacing
        let baseAttributes: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ]
        guard parseInlineMarkdown else {
            return NSAttributedString(string: text, attributes: baseAttributes)
        }
        let parsed = (try? NSMutableAttributedString(
            markdown: text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? NSMutableAttributedString(string: text)
        let fullRange = NSRange(location: 0, length: parsed.length)
        // Keep bold/italic intent from the markdown parse, but apply this
        // surface's font family, size, colour and paragraph spacing.
        parsed.enumerateAttribute(.font, in: fullRange) { value, range, _ in
            var traits: NSFontTraitMask = []
            if let existing = value as? NSFont {
                let symbolic = existing.fontDescriptor.symbolicTraits
                if symbolic.contains(.bold) { traits.insert(.boldFontMask) }
                if symbolic.contains(.italic) { traits.insert(.italicFontMask) }
            }
            let resolved = NSFontManager.shared.convert(font, toHaveTrait: traits)
            parsed.addAttributes([
                .font: resolved,
                .foregroundColor: color,
                .paragraphStyle: paragraph,
            ], range: range)
        }
        return parsed
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var onSelectionChange: (String?, CGRect?) -> Void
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
    var parseInlineMarkdown: Bool = false
    var hugContent: Bool = false
    var onSelection: (String?, CGRect?) -> Void = { _, _ in }

    @State private var frame: CGRect = .zero

    var body: some View {
        SelectableText(text: text,
                       font: font,
                       color: color,
                       lineSpacing: lineSpacing,
                       parseInlineMarkdown: parseInlineMarkdown,
                       hugContent: hugContent,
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
