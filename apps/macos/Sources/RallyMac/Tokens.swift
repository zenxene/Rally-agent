import SwiftUI

/// Design tokens: single source of truth for bar height, type scale,
/// corner radii, spacing, icon sizes and motion. Colors stay in
/// RallyTheme (MD3 seed system); nothing here hard-codes a color.
/// M2/P0: panel radius returns to the original 24 (audit: big cards
/// 26/28 in Electron; 24 keeps the 4pt gap concentric feel), identity
/// name back to 36, motion springs tokenised from md3/springs.ts.
enum DesignTokens {
    // Top bar: traffic-light center and toolbar-control center both derive
    // from barHeight / 2. Never hard-code a traffic-light y elsewhere.
    // The bar is its own row again; the cards sit panelInset below it.
    static let barHeight: CGFloat = 40
    static var barCenterY: CGFloat { barHeight / 2 }
    static var panelHeaderHeight: CGFloat { 48 }

    // Layout
    static let sidebarWidth: CGFloat = 240
    static let sidebarRailWidth: CGFloat = 56
    static let panelInset: CGFloat = 4
    static let dividerWidth: CGFloat = 4
    static let contentMaxWidth: CGFloat = 720

    // Corner radii. Panel radius matches the window's own corner (measured
    // 9pt on this macOS build) so the cards' four corners read as the same
    // curvature as the window frame; composer and cards keep the original
    // larger radii for their own shapes.
    static let radiusPanel: CGFloat = 9
    static var panelRadius: CGFloat { radiusPanel }
    static let radiusComposer: CGFloat = 26
    static let radiusCard: CGFloat = 24
    static let radiusInner: CGFloat = 10
    static let radiusRow: CGFloat = 8

    // Panel header rows use barHeight above; capsule tabs are 30pt tall.
    static let capsuleTabHeight: CGFloat = 30

    // Spacing, 4pt scale.
    static let space1: CGFloat = 4
    static let space2: CGFloat = 8
    static let space3: CGFloat = 12
    static let space4: CGFloat = 16
    static let space6: CGFloat = 24

    // Icon sizes, three tiers.
    static let iconSmall: CGFloat = 14
    static let iconMedium: CGFloat = 16
    static let iconLarge: CGFloat = 20

    // Type scale. identityLarge is the workstation mascot name (36,
    // original IdentityCard); identity kept for smaller surfaces.
    static let fontIdentityLarge = Font.system(size: 36, weight: .semibold)
    static let fontIdentity = Font.system(size: 28, weight: .semibold)
    static let fontTitle = Font.system(size: 20, weight: .semibold)
    static let fontBodyPlus = Font.system(size: 14.5)
    static let fontBody = Font.system(size: 14)
    static let fontLabel = Font.system(size: 13)
    static let fontCaptionPlus = Font.system(size: 12.5)
    static let fontCaption = Font.system(size: 12)
    static let fontMicro = Font.system(size: 11)
    static let fontMono = Font.system(size: 12.5, design: .monospaced)
    static let fontMonoMicro = Font.system(size: 10, design: .monospaced)

    // Motion: Electron md3/springs.ts physics (stiffness/damping)
    // converted to SwiftUI spring(response:dampingFraction:):
    // response = 2π/√k, dampingFraction = c/(2√k).
    // FAST 600/23, JELLY 520/16, LAYOUT 390/25, PANEL 330/26.
    static let springFast = Animation.spring(response: 0.26, dampingFraction: 0.47)
    static let springJelly = Animation.spring(response: 0.28, dampingFraction: 0.35)
    static let springLayout = Animation.spring(response: 0.32, dampingFraction: 0.63)
    static let springPanel = Animation.spring(response: 0.35, dampingFraction: 0.72)

    /// Reduced-motion downgrade: short linear instead of any spring.
    static func motion(_ animation: Animation, reduceMotion: Bool) -> Animation {
        reduceMotion ? .linear(duration: 0.12) : animation
    }
}

/// Press morph: scale down while pressed with the FAST spring
/// (original state-layer + morph), linear under reduced motion.
struct PressMorphButtonStyle: ButtonStyle {
    var reduceMotion: Bool = false
    var pressedScale: CGFloat = 0.94

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? pressedScale : 1)
            .opacity(configuration.isPressed ? 0.85 : 1)
            .animation(DesignTokens.motion(DesignTokens.springFast,
                                           reduceMotion: reduceMotion),
                       value: configuration.isPressed)
    }
}

// MARK: - Aurora ambient light (P0)
//
// Electron audit values (renderer/md3/styles.css): workstation stage is
// surface-container-low with two radial washes — top-left
// primary-container 48% → transparent at 72%, bottom-right
// tertiary-container 36% → transparent at 74%; dark mode 34%/22%.
// Chat stage is surface with one top-centre radial, primary-container
// 24% (dark 16%) → transparent at 75%. SwiftUI RadialGradient is
// circular (CSS uses ellipses), so radius derives from the larger
// dimension; centres match the CSS positions. Seed-driven: colours
// come from the theme, so every preset recolours the aurora.

struct WorkstationAmbientBackground: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        GeometryReader { geo in
            let radius = max(geo.size.width, geo.size.height) * 0.85
            let dark = colorScheme == .dark
            ZStack {
                theme.surfaceContainerLow
                RadialGradient(
                    stops: [
                        .init(color: theme.primaryContainer.opacity(dark ? 0.34 : 0.48), location: 0),
                        .init(color: theme.primaryContainer.opacity(0), location: 0.72),
                    ],
                    center: UnitPoint(x: 0.18, y: 0),
                    startRadius: 0, endRadius: radius)
                RadialGradient(
                    stops: [
                        .init(color: theme.tertiaryContainer.opacity(dark ? 0.22 : 0.36), location: 0),
                        .init(color: theme.tertiaryContainer.opacity(0), location: 0.74),
                    ],
                    center: UnitPoint(x: 0.92, y: 0.96),
                    startRadius: 0, endRadius: radius)
            }
        }
    }
}

struct ChatAmbientBackground: View {
    @Environment(\.rallyTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        GeometryReader { geo in
            let dark = colorScheme == .dark
            ZStack {
                theme.surface
                RadialGradient(
                    stops: [
                        .init(color: theme.primaryContainer.opacity(dark ? 0.16 : 0.24), location: 0),
                        .init(color: theme.primaryContainer.opacity(0), location: 0.75),
                    ],
                    center: UnitPoint(x: 0.5, y: -0.08),
                    startRadius: 0,
                    endRadius: max(geo.size.width, geo.size.height) * 0.7)
            }
        }
    }
}
