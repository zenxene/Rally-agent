import AppKit
import SwiftUI

/// Mascot pose, mirroring `AgentStateId` in
/// src/renderer/src/mascot/types.ts. The Electron original
/// (MochiMascotSvg) animates a 1915-line interactive SVG with spring
/// physics per pose; there are no static per-state frames to lift, so
/// the Swift port expresses each pose around the single artwork:
/// a distinct rest transform (tilt / offset / squash, derived from the
/// SVG pose trajectories), a restrained oscillation around it, and a
/// status ring/dot in theme colours. Pose changes spring between
/// transforms — no hard cuts.
enum MascotPose: String, CaseIterable, Equatable {
    case idle
    case thinking
    case searching
    case orchestrating
    case coding
    case replying
    case completed
    case error

    /// Activity → pose, exactly `ACTIVITY_POSES` in
    /// src/renderer/src/mascot/state.ts, plus direct pose ids so a
    /// caller that already resolved state (including the brief
    /// completed/error result window) can pass it through. Unknown or
    /// nil activity is idle, matching `resolveMascotState`.
    static func resolve(activity: String?) -> MascotPose {
        switch activity {
        case "thinking", "compacting": return .thinking
        case "querying": return .searching
        case "planning", "orchestrating": return .orchestrating
        case "tooling": return .coding
        case "replying": return .replying
        case "searching": return .searching
        case "coding": return .coding
        case "completed": return .completed
        case "error": return .error
        default: return .idle
        }
    }

    /// One end of the pose oscillation. Offsets are fractions of the
    /// artwork size so the same pose reads at avatar and hero sizes.
    struct Transform: Equatable {
        var scaleX: CGFloat = 1
        var scaleY: CGFloat = 1
        var rotationDegrees: Double = 0
        var offsetX: CGFloat = 0
        var offsetY: CGFloat = 0
    }

    /// Rest pose (also the static pose under Reduce Motion / when
    /// `animated` is off), distilled from the SVG trajectories:
    /// thinking tilts the head further over, searching leans into the
    /// scan, orchestrating rises, coding hunches over the ribbon,
    /// completed crouches before the jump, error droops and shrinks.
    var rest: Transform {
        switch self {
        case .idle:
            return Transform()
        case .thinking:
            return Transform(scaleX: 1.01, scaleY: 0.99,
                             rotationDegrees: -6, offsetX: -0.02, offsetY: -0.02)
        case .searching:
            return Transform(scaleX: 1.02, scaleY: 0.98,
                             rotationDegrees: -5, offsetX: -0.045, offsetY: -0.02)
        case .orchestrating:
            return Transform(scaleY: 1.01, offsetY: -0.03)
        case .coding:
            return Transform(scaleX: 1.025, scaleY: 0.98,
                             rotationDegrees: -1.5, offsetY: 0.015)
        case .replying:
            return Transform(rotationDegrees: -3)
        case .completed:
            return Transform(scaleX: 1.03, scaleY: 0.97, offsetY: 0.01)
        case .error:
            return Transform(scaleX: 0.99, scaleY: 0.975,
                             rotationDegrees: -3, offsetX: -0.012, offsetY: 0.015)
        }
    }

    /// Far end of the oscillation: idle breathing, thinking sway,
    /// searching figure-eight scan (horizontal sweep), orchestrating
    /// conducting bob, coding tap bounce, replying syllable bounce,
    /// completed jump, error shiver. Amplitudes are deliberately
    /// smaller than the SVG's — quiet, low-disturbance.
    var peak: Transform {
        switch self {
        case .idle:
            return Transform(scaleX: 0.99, scaleY: 1.025,
                             rotationDegrees: 1, offsetY: -0.015)
        case .thinking:
            return Transform(scaleX: 0.99, scaleY: 1.01,
                             rotationDegrees: -3, offsetX: 0.01, offsetY: -0.03)
        case .searching:
            return Transform(scaleX: 0.99, scaleY: 1.01,
                             rotationDegrees: 5, offsetX: 0.045, offsetY: -0.03)
        case .orchestrating:
            return Transform(scaleX: 0.985, scaleY: 1.03,
                             rotationDegrees: 3, offsetY: -0.06)
        case .coding:
            return Transform(scaleX: 1.01, scaleY: 0.995,
                             rotationDegrees: 1.5, offsetY: 0.03)
        case .replying:
            return Transform(scaleX: 0.99, scaleY: 1.02,
                             rotationDegrees: 3, offsetY: -0.035)
        case .completed:
            return Transform(scaleX: 0.97, scaleY: 1.05,
                             rotationDegrees: 4, offsetY: -0.07)
        case .error:
            return Transform(scaleX: 0.99, scaleY: 0.975,
                             rotationDegrees: 3, offsetX: 0.012, offsetY: 0.02)
        }
    }

    /// Half-cycle duration of the oscillation, seconds.
    var tempo: Double {
        switch self {
        case .idle: return 1.6
        case .thinking: return 1.1
        case .searching: return 0.85
        case .orchestrating: return 0.75
        case .coding: return 0.28
        case .replying: return 0.55
        case .completed: return 0.5
        case .error: return 0.22
        }
    }

    var saturation: Double {
        self == .error ? 0.7 : 1
    }
}

/// The real Rally companion artwork with the ported pose state machine.
///
/// Source: src/renderer/src/assets/rally-mark.png (the same static art
/// the Electron RallyMark uses, generated from the app icon), embedded
/// via MascotData.
///
/// Usage: MascotImage(size: 128, activity: sidecar.chatState?.header.activity)
/// `activity` accepts chat activity ids (thinking/querying/planning/
/// orchestrating/tooling/compacting/replying) and mascot pose ids
/// (idle/thinking/searching/orchestrating/coding/replying/completed/
/// error); nil means idle.
struct MascotImage: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let size: CGFloat
    var activity: String? = nil
    /// Ring + status dot. Turn off where the surrounding UI already
    /// shows status (e.g. inside PresenceCapsule) or at hero size.
    var showStatus: Bool = true
    /// Continuous pose oscillation. Off for per-message avatars: one
    /// repeatForever animation per row keeps the render loop busy
    /// forever. The rest pose still differs per state.
    var animated: Bool = true

    @State private var atPeak = false
    @State private var restartTask: Task<Void, Never>?

    private var pose: MascotPose { MascotPose.resolve(activity: activity) }

    private var statusColor: Color {
        switch pose {
        case .idle: return theme.outlineVariant
        case .thinking, .coding: return theme.primary
        case .searching: return theme.secondary
        case .orchestrating: return theme.tertiary
        case .replying: return theme.tertiary
        case .completed: return theme.ok
        case .error: return theme.error
        }
    }

    private var transform: MascotPose.Transform {
        atPeak ? pose.peak : pose.rest
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            artwork
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
                .overlay {
                    if showStatus {
                        RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                            .stroke(statusColor.opacity(pose == .idle ? 0.5 : 0.9),
                                    lineWidth: max(1.5, size * 0.03))
                    }
                }
                .saturation(pose.saturation)
                .scaleEffect(x: transform.scaleX, y: transform.scaleY)
                .rotationEffect(.degrees(transform.rotationDegrees))
                .offset(x: transform.offsetX * size,
                        y: transform.offsetY * size)
                // Pose changes spring between transforms instead of
                // cutting, even when the oscillation is off.
                .animation(.spring(response: 0.45, dampingFraction: 0.82),
                           value: pose)
            if showStatus {
                Circle()
                    .fill(statusColor)
                    .frame(width: max(7, size * 0.18), height: max(7, size * 0.18))
                    .overlay {
                        Circle().stroke(theme.surfaceContainerLowest, lineWidth: max(1.5, size * 0.035))
                    }
                    .offset(x: size * 0.04, y: size * 0.04)
                    .animation(.easeInOut(duration: 0.3), value: pose)
            }
        }
        .frame(width: size, height: size)
        .onAppear { restartOscillation() }
        .onChange(of: activity) { _, _ in restartOscillation() }
        .onChange(of: animated) { _, _ in restartOscillation() }
        .onChange(of: reduceMotion) { _, _ in restartOscillation() }
        .onDisappear { restartTask?.cancel() }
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

    /// Settle to the (new) rest pose with a spring, then oscillate
    /// rest ↔ peak at the pose tempo. The settle step is what makes a
    /// pose change read as a transition rather than a jump between two
    /// unrelated repeatForever cycles.
    private func restartOscillation() {
        restartTask?.cancel()
        withAnimation(.spring(response: 0.45, dampingFraction: 0.82)) {
            atPeak = false
        }
        guard animated, !reduceMotion else { return }
        let tempo = pose.tempo
        restartTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(0.35))
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: tempo).repeatForever(autoreverses: true)) {
                atPeak = true
            }
        }
    }

    private static let bundledImage: NSImage? = {
        guard let data = Data(base64Encoded: MascotData.pngBase64) else {
            return nil
        }
        return NSImage(data: data)
    }()
}
