import AppKit
import SwiftTerm
import SwiftUI

/// SwiftTerm-backed terminal surface (VT/xterm emulation, scrollback,
/// selection, IME). Replaces the old ANSI-stripped NSTextView: the model
/// now keeps the raw PTY stream and this view feeds only the new suffix
/// into the emulator, so full-screen programs (vim, top, pagers) render
/// correctly and a recreated view can replay the buffered stream.
///
/// Keyboard/paste input leaves through `onSend` as raw bytes for the
/// sidecar `terminal:write` channel; grid changes leave through
/// `onResize` for `terminal:resize`. The channel contract is unchanged.
struct TerminalOutputView: NSViewRepresentable {
    /// Raw PTY output (escape sequences intact), tail-trimmed by the model.
    let rawOutput: String
    let theme: RallyTheme
    let onSend: (ArraySlice<UInt8>) -> Void
    let onResize: (Int, Int) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onSend: onSend, onResize: onResize)
    }

    func makeNSView(context: Context) -> SwiftTerm.TerminalView {
        let view = SwiftTerm.TerminalView(
            frame: .zero,
            font: NSFont.monospacedSystemFont(ofSize: 12.5, weight: .regular))
        view.terminalDelegate = context.coordinator
        applyTheme(to: view)
        return view
    }

    func updateNSView(_ view: SwiftTerm.TerminalView, context: Context) {
        // Closures capture the current sidecar/model; refresh them so a
        // long-lived NSView never writes to a stale session.
        context.coordinator.onSend = onSend
        context.coordinator.onResize = onResize
        applyTheme(to: view)

        let previous = context.coordinator.lastFed
        if rawOutput.hasPrefix(previous) {
            let suffix = String(rawOutput.dropFirst(previous.count))
            if !suffix.isEmpty {
                view.feed(text: suffix)
            }
        } else {
            // The model's tail trim (or a session switch) broke the
            // prefix: full reset (RIS) and replay the retained stream
            // rather than trying to diff escape sequences.
            view.feed(text: "\u{1B}c" + rawOutput)
        }
        context.coordinator.lastFed = rawOutput

        // Take keyboard focus once, when the view first lands in a
        // window; never steal it back on later SwiftUI updates.
        if !context.coordinator.didFocus, let window = view.window {
            context.coordinator.didFocus = true
            window.makeFirstResponder(view)
        }
    }

    private func applyTheme(to view: SwiftTerm.TerminalView) {
        let foreground = NSColor(theme.onSurface)
        let background = NSColor(theme.surfaceContainerLowest)
        let caret = NSColor(theme.primary)
        if view.nativeForegroundColor != foreground {
            view.nativeForegroundColor = foreground
        }
        if view.nativeBackgroundColor != background {
            view.nativeBackgroundColor = background
        }
        if view.caretColor != caret {
            view.caretColor = caret
        }
    }

    final class Coordinator: NSObject, TerminalViewDelegate {
        var onSend: (ArraySlice<UInt8>) -> Void
        var onResize: (Int, Int) -> Void
        var lastFed = ""
        var didFocus = false

        init(onSend: @escaping (ArraySlice<UInt8>) -> Void,
             onResize: @escaping (Int, Int) -> Void) {
            self.onSend = onSend
            self.onResize = onResize
        }

        // MARK: - TerminalViewDelegate

        func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) {
            onSend(data)
        }

        func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) {
            onResize(newCols, newRows)
        }

        func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) {
            // The header shows shell + cwd from sidecar state; OSC titles
            // are not surfaced.
        }

        func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {
            // cwd comes from sidecar session state, not OSC 7.
        }

        func scrolled(source: SwiftTerm.TerminalView, position: Double) {}

        func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}

        func bell(source: SwiftTerm.TerminalView) {
            // Restrained: no system beep for terminal bells.
        }

        func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) {
            // OSC 52 copy: honour it, like other terminal emulators.
            guard let text = String(data: content, encoding: .utf8) else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        }

        func clipboardRead(source: SwiftTerm.TerminalView) -> Data? {
            // OSC 52 read stays denied: a program in the terminal must
            // not silently read the user's clipboard.
            nil
        }
    }
}
