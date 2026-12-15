import AppKit
import SwiftUI


/// Multi-line composer input backed by NSTextView.
///
/// SwiftUI's `TextField(axis: .vertical)` did not reflow while text was
/// typed: it kept everything on one clipped line and its height never grew,
/// so the composer never switched to the stacked layout. Only a paste
/// re-wrapped. A real text view reflows on every keystroke and reports its
/// own laid-out height, which is what this field does.
struct ComposerTextView: NSViewRepresentable {
    @Binding var text: String
    @Binding var isFocused: Bool
    var font: NSFont
    var textColor: NSColor
    /// Visible line cap; beyond it the field scrolls internally.
    var lineLimit: Int = 6
    /// Reports the field's laid-out height (one line, two lines, …).
    var onHeightChange: (CGFloat) -> Void = { _ in }
    var onSubmit: () -> Void = {}

    /// Breathing room above/below the text inside the field.
    private var verticalInset: CGFloat { 6 }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = FieldScrollView()
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.hasHorizontalScroller = false
        scroll.hasVerticalScroller = false
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.verticalScrollElasticity = .none
        scroll.coordinator = context.coordinator

        let view = NSTextView()
        view.delegate = context.coordinator
        view.isEditable = true
        view.isSelectable = true
        view.drawsBackground = false
        view.isRichText = false
        view.importsGraphics = false
        view.allowsUndo = true
        // NO-UI-02: input fields must never grow a focus-coloured border.
        view.focusRingType = .none
        view.textContainerInset = NSSize(width: 0, height: verticalInset)
        view.textContainer?.lineFragmentPadding = 0
        view.textContainer?.widthTracksTextView = true
        view.textContainer?.heightTracksTextView = false
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = false
        view.minSize = NSSize(width: 0, height: 0)
        view.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude,
                              height: CGFloat.greatestFiniteMagnitude)
        view.font = font
        view.textColor = textColor
        view.string = text

        scroll.documentView = view
        context.coordinator.textView = view
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let view = scroll.documentView as? NSTextView else { return }
        if view.string != text {
            view.string = text
            view.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
        }
        if view.font != font { view.font = font }
        view.textColor = textColor
        if view.frame.width > 1 {
            context.coordinator.report(measureHeight(in: view, width: view.frame.width))
        }
        guard isFocused, view.window?.firstResponder !== view else { return }
        context.coordinator.focusWhenReady(view, attempt: 0)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView,
                      context: Context) -> CGSize? {
        // Prefer the width SwiftUI actually laid the view out at: the first
        // proposal can be wider than the slot the HStack ends up giving the
        // field, and laying the text out at the wider number keeps it on one
        // clipped line instead of wrapping.
        let laidOut = nsView.bounds.width
        guard let width = (laidOut > 1 ? laidOut : proposal.width),
              width.isFinite, width > 0,
              let view = nsView.documentView as? NSTextView
        else { return nil }
        let height = measureHeight(in: view, width: width)
        context.coordinator.report(height)
        return CGSize(width: width, height: height)
    }

    /// Lays the text out at the given width and returns the height the field
    /// wants, clamped to `lineLimit`. The document view is kept as tall as
    /// its text so the inner scroll view can reveal the caret once capped.
    func measureHeight(in view: NSTextView, width: CGFloat) -> CGFloat {
        guard let container = view.textContainer, let layout = view.layoutManager else { return 0 }
        if abs(view.frame.width - width) > 0.5 {
            view.setFrameSize(NSSize(width: width, height: view.frame.height))
        }
        container.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
        layout.ensureLayout(for: container)

        let lineHeight = ceil(layout.defaultLineHeight(for: font))
        let content = ceil(layout.usedRect(for: container).height) + verticalInset * 2
        let oneLine = lineHeight + verticalInset * 2
        let capped = min(max(content, oneLine), lineHeight * CGFloat(lineLimit) + verticalInset * 2)

        let documentHeight = max(content, capped)
        if abs(view.frame.height - documentHeight) > 0.5 {
            view.setFrameSize(NSSize(width: width, height: documentHeight))
        }
        return capped
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerTextView
        weak var textView: NSTextView?
        var reportedHeight: CGFloat = 0

        init(_ parent: ComposerTextView) {
            self.parent = parent
        }

        /// Only forward real changes; the caller may apply this as a frame,
        /// so echoing the same value back would loop layout forever.
        func report(_ height: CGFloat) {
            guard height > 0, abs(height - reportedHeight) > 0.5 else { return }
            reportedHeight = height
            let parent = self.parent
            DispatchQueue.main.async { parent.onHeightChange(height) }
        }

        /// AppKit layout is the only place that knows the field's final
        /// width; SwiftUI's first proposal can be wider than the slot the
        /// HStack gives us. Laying the text out at the real width is what
        /// makes it wrap where the user sees the edge.
        func layoutChanged(width: CGFloat) {
            guard let view = textView, width > 1 else { return }
            if abs(view.frame.width - width) > 0.5 {
                view.setFrameSize(NSSize(width: width, height: view.frame.height))
            }
            report(parent.measureHeight(in: view, width: width))
        }

        /// The view only gains a window after SwiftUI finishes inserting it,
        /// so a single attempt right after updateNSView can be too early.
        func focusWhenReady(_ view: NSTextView, attempt: Int) {
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self, let view, self.parent.isFocused else { return }
                if view.window == nil, attempt < 10 {
                    self.focusWhenReady(view, attempt: attempt + 1)
                    return
                }
                guard let window = view.window, window.firstResponder !== view else { return }
                window.makeFirstResponder(view)
            }
        }

        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            if parent.text != view.string { parent.text = view.string }
            view.scrollRangeToVisible(view.selectedRange())
            // SwiftUI does not re-measure a representable just because its
            // content grew, so every edit reports the height the field now
            // needs; the composer applies it as a frame.
            if view.frame.width > 1 {
                report(parent.measureHeight(in: view, width: view.frame.width))
            }
        }


        func textDidBeginEditing(_ notification: Notification) {
            if !parent.isFocused { parent.isFocused = true }
        }

        func textDidEndEditing(_ notification: Notification) {
            if parent.isFocused { parent.isFocused = false }
        }

        /// Return sends; Shift/Option+Return inserts a newline.
        func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
            let flags = NSApp.currentEvent?.modifierFlags ?? []
            if flags.contains(.shift) || flags.contains(.option) {
                textView.insertNewlineIgnoringFieldEditor(nil)
            } else {
                parent.onSubmit()
            }
            return true
        }
    }
}

/// NSScrollView that tells the coordinator when its laid-out width changes,
/// which is the width the user actually sees the text wrap at.
private final class FieldScrollView: NSScrollView {
    weak var coordinator: ComposerTextView.Coordinator?

    override func layout() {
        super.layout()
        coordinator?.layoutChanged(width: bounds.width)
    }
}
