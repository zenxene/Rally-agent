import SwiftUI

/// M1.6 design tokens: single source of truth for bar height, type scale,
/// corner radii, spacing and icon sizes (spec §6 D2/D5/D6). Colors stay in
/// RallyTheme (MD3 seed system); nothing here hard-codes a color.
enum DesignTokens {
    // Top bar: traffic-light center and toolbar-control center both derive
    // from barHeight / 2. Never hard-code a traffic-light y elsewhere.
    static let barHeight: CGFloat = 40
    static var barCenterY: CGFloat { barHeight / 2 }

    // Layout
    static let sidebarWidth: CGFloat = 240
    static let sidebarRailWidth: CGFloat = 56
    static let panelInset: CGFloat = 4
    static let dividerWidth: CGFloat = 4
    static let contentMaxWidth: CGFloat = 720

    // Corner radii, three tiers, concentric (outer = inner + inset gap).
    static let radiusPanel: CGFloat = 14
    static let radiusInner: CGFloat = 10
    static let radiusRow: CGFloat = 8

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

    // Type scale. identity is the single exception tier for the mascot name.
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
}
