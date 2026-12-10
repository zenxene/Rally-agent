import AppKit
import SwiftUI

/// The real Rally companion artwork, replacing the drawn placeholder cat.
///
/// Source: src/renderer/src/assets/rally-mark.png (the same static art
/// the Electron RallyMark uses, generated from the app icon), copied to
/// apps/macos/Resources/mascot.png and bundled by build-app.sh. The
/// original's animated mascot is a 1915-line interactive SVG
/// (MochiMascotSvg, 8 states) with no static per-state frames to lift,
/// so state is expressed around the single image instead: a status
/// ring/dot in theme colors plus a breathing/pulse scale whose tempo
/// follows activity. Porting the SVG state machine is a later round.
///
/// Usage: MascotImage(size: 128, activity: sidecar.chatState?.header.activity)
/// `activity` accepts both chat activity ids (thinking/querying/
/// planning/orchestrating/tooling/compacting/replying) and mascot state
/// ids (idle/searching/coding/completed/error); nil means idle.
struct MascotImage: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let size: CGFloat
    var activity: String? = nil
    /// Ring + status dot. Turn off where the surrounding UI already
    /// shows status (e.g. inside PresenceCapsule) or at hero size.
    var showStatus: Bool = true
    /// Continuous breathing. Off for per-message avatars: one
    /// repeatForever animation per row keeps the render loop busy forever.
    var animated: Bool = true

    @State private var pulsing = false

    private enum Mood {
        case idle, working, replying, completed, error
    }

    private var mood: Mood {
        switch activity {
        case "thinking", "querying", "planning", "orchestrating",
             "tooling", "compacting", "searching", "coding":
            return .working
        case "replying":
            return .replying
        case "completed":
            return .completed
        case "error":
            return .error
        default:
            return .idle
        }
    }

    private var statusColor: Color {
        switch mood {
        case .idle: return theme.outlineVariant
        case .working: return theme.primary
        case .replying: return theme.tertiary
        case .completed: return theme.ok
        case .error: return theme.error
        }
    }

    /// Breathing tempo per mood; nil means hold still.
    private var pulse: (duration: Double, scale: CGFloat)? {
        switch mood {
        case .idle: return (2.4, 1.02)
        case .working: return (0.9, 1.05)
        case .replying: return (0.6, 1.04)
        case .completed, .error: return nil
        }
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            artwork
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
                .overlay {
                    if showStatus {
                        RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                            .stroke(statusColor.opacity(mood == .idle ? 0.5 : 0.9),
                                    lineWidth: max(1.5, size * 0.03))
                    }
                }
                .scaleEffect(pulsing ? (pulse?.scale ?? 1) : 1)
            if showStatus {
                Circle()
                    .fill(statusColor)
                    .frame(width: max(7, size * 0.18), height: max(7, size * 0.18))
                    .overlay {
                        Circle().stroke(theme.surfaceContainerLowest, lineWidth: max(1.5, size * 0.035))
                    }
                    .offset(x: size * 0.04, y: size * 0.04)
            }
        }
        .frame(width: size, height: size)
        .onAppear { restartPulse() }
        .onChange(of: activity) { _, _ in restartPulse() }
        .accessibilityLabel("Rally 吉祥物")
    }

    @ViewBuilder
    private var artwork: some View {
        if let image = Self.bundledImage {
            Image(nsImage: image)
                .resizable()
                .interpolation(.high)
                .aspectRatio(contentMode: .fill)
        } else {
            // Dev builds run outside an .app bundle have no Resources;
            // keep a themed placeholder instead of a blank hole.
            ZStack {
                theme.primaryContainer
                Image(systemName: "sparkles")
                    .font(.system(size: size * 0.4))
                    .foregroundStyle(theme.onPrimaryContainer)
            }
        }
    }

    private func restartPulse() {
        pulsing = false
        guard animated, !reduceMotion, let pulse else { return }
        withAnimation(.easeInOut(duration: pulse.duration).repeatForever(autoreverses: true)) {
            pulsing = true
        }
    }

    private static let bundledImage: NSImage? = {
        guard let data = Data(base64Encoded: MascotData.pngBase64) else {
            return nil
        }
        return NSImage(data: data)
    }()
}
