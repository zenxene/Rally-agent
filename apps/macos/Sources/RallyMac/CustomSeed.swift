import AppKit
import SwiftUI

/// Custom seed color: degraded approximation of the original generator.
///
/// The Electron original (src/renderer/src/md3/theme.ts) runs
/// material-color-utilities HCT (CAM16 hue/chroma + L* tone) with
/// SchemeFidelity (2025 spec) to derive every token from an arbitrary
/// seed hex, and Blend.harmonize for the ok/warn semantic roles.
/// Porting that faithfully means porting CAM16, the HCT tone solver,
/// the 2025 fidelity palette rules and harmonize — several thousand
/// lines with no existing Swift port in this repo; that is the real
/// "custom seed equivalence" milestone and it is NOT done here.
///
/// This file is the interim approximation: take the nearest of the 6
/// preset themes (whose values are exact HCT output), rotate every
/// token's hue by the seed's hue offset in HSV space, scale saturation
/// by the seed/preset saturation ratio, and pin primaryContainer to
/// the seed itself (SchemeFidelity does exactly that — see the preset
/// tables, where primaryContainer always equals the seed hex).
///
/// Known differences from the original, by construction:
/// - HSV hue is not CAM16 hue: rotations are perceptually uneven,
///   most visibly in blues/purples and for saturated seeds.
/// - Tone relationships come from the base preset, so a very light or
///   very dark custom seed does not move token lightness the way
///   SchemeFidelity would; only a clamped brightness nudge is applied
///   to the main chromatic roles.
/// - Secondary/tertiary palette derivation (chroma caps, tertiary hue
///   rotation rules) is inherited from the nearest preset, not
///   recomputed from the seed.
/// - ok/warn "harmonize" here is a capped hue nudge toward the seed,
///   not Blend.harmonize with its chroma floor.
/// Preset themes are untouched: this only adds the custom path.
///
/// Data-layer entry for the UI: store the hex with
/// `@AppStorage(CustomSeed.storageKey)` and set the existing seed
/// preset selection to `CustomSeed.presetID` ("custom"); resolve the
/// theme through `CustomSeed.resolvedTheme(presetID:customHex:dark:)`.
enum CustomSeed {
    /// AppStorage/UserDefaults key for the custom seed hex ("#RRGGBB").
    static let storageKey = "rally.customSeedHex"
    /// Value for the existing seed-preset selection meaning "custom".
    static let presetID = "custom"
    static let defaultHex = "#33658E"

    /// Seed hexes of the 6 presets, mirroring SEED_PRESETS in
    /// md3/theme.ts (same list ContentView's seedPresets carries).
    private static let presetSeeds: [(id: String, hex: String)] = [
        ("mist", "#33658E"),
        ("cocoa", "#8F6249"),
        ("seafoam", "#0F7E7B"),
        ("iris", "#6854A4"),
        ("orbit", "#5263E0"),
        ("sage", "#3B6C4E"),
    ]

    /// Same acceptance rule as the original: exactly #RRGGBB.
    static func isValid(_ hex: String) -> Bool {
        parse(hex) != nil
    }

    /// Theme for a preset selection that may be "custom". Falls back to
    /// the named preset (or mist) when the custom hex is invalid, the
    /// same fallback spirit as generateMd3Tokens' safeHex.
    static func resolvedTheme(presetID: String, customHex: String, dark: Bool) -> RallyTheme {
        if presetID == Self.presetID, let theme = theme(customHex: customHex, dark: dark) {
            return theme
        }
        return RallyTheme.preset(presetID, dark: dark)
    }

    /// Approximate theme for an arbitrary seed hex; nil if invalid.
    static func theme(customHex: String, dark: Bool) -> RallyTheme? {
        guard let seed = parse(customHex) else { return nil }
        let seedHSB = hsb(of: seed)

        // Nearest preset by circular hue distance. A near-gray seed has
        // no meaningful hue: keep the default base, rotate nothing, and
        // let the saturation scale pull the theme toward gray.
        let achromatic = seedHSB.saturation < 0.08
        let nearest = achromatic
            ? presetSeeds[0]
            : presetSeeds.min { lhs, rhs in
                hueDistance(seedHSB.hue, hsb(of: parse(lhs.hex)!).hue)
                    < hueDistance(seedHSB.hue, hsb(of: parse(rhs.hex)!).hue)
            }!
        let presetHSB = hsb(of: parse(nearest.hex)!)
        let base = RallyTheme.preset(nearest.id, dark: dark)

        let hueDelta = achromatic ? 0 : signedHueDelta(from: presetHSB.hue, to: seedHSB.hue)
        let satScale = clamp(seedHSB.saturation / max(presetHSB.saturation, 0.05), 0.25, 1.5)
        // Lightness nudge for main roles only; surfaces keep the base
        // preset's tone ladder (see header comment).
        let brightScale = clamp(seedHSB.brightness / max(presetHSB.brightness, 0.05), 0.85, 1.15)
        // Semantic roles nudge toward the seed hue, capped like
        // harmonize, instead of rotating with it.
        let semanticDelta = clamp(hueDelta, -0.06, 0.06) * 0.5

        func chromatic(_ color: Color) -> Color {
            rotate(color, hueDelta: hueDelta, satScale: satScale, brightScale: brightScale)
        }
        func tinted(_ color: Color) -> Color {
            // Containers, fixed roles, neutrals: hue + saturation only,
            // so the preset's tone relationships survive.
            rotate(color, hueDelta: hueDelta, satScale: satScale, brightScale: 1)
        }
        func semantic(_ color: Color) -> Color {
            rotate(color, hueDelta: semanticDelta, satScale: 1, brightScale: 1)
        }

        return RallyTheme(
            primary: chromatic(base.primary),
            onPrimary: bestForeground(on: chromatic(base.primary)),
            primaryContainer: Color(hex: customHex),
            onPrimaryContainer: bestForeground(on: Color(hex: customHex)),
            primaryFixed: tinted(base.primaryFixed),
            primaryFixedDim: tinted(base.primaryFixedDim),
            onPrimaryFixed: tinted(base.onPrimaryFixed),
            secondary: chromatic(base.secondary),
            onSecondary: tinted(base.onSecondary),
            secondaryContainer: tinted(base.secondaryContainer),
            onSecondaryContainer: tinted(base.onSecondaryContainer),
            tertiary: chromatic(base.tertiary),
            onTertiary: tinted(base.onTertiary),
            tertiaryContainer: tinted(base.tertiaryContainer),
            onTertiaryContainer: tinted(base.onTertiaryContainer),
            error: semantic(base.error),
            onError: semantic(base.onError),
            errorContainer: semantic(base.errorContainer),
            onErrorContainer: semantic(base.onErrorContainer),
            surface: tinted(base.surface),
            surfaceDim: tinted(base.surfaceDim),
            surfaceBright: tinted(base.surfaceBright),
            surfaceContainerLowest: tinted(base.surfaceContainerLowest),
            surfaceContainerLow: tinted(base.surfaceContainerLow),
            surfaceContainer: tinted(base.surfaceContainer),
            surfaceContainerHigh: tinted(base.surfaceContainerHigh),
            surfaceContainerHighest: tinted(base.surfaceContainerHighest),
            onSurface: tinted(base.onSurface),
            onSurfaceVariant: tinted(base.onSurfaceVariant),
            outline: tinted(base.outline),
            outlineVariant: tinted(base.outlineVariant),
            inverseSurface: tinted(base.inverseSurface),
            inverseOnSurface: tinted(base.inverseOnSurface),
            inversePrimary: chromatic(base.inversePrimary),
            ok: semantic(base.ok),
            onOk: semantic(base.onOk),
            okContainer: semantic(base.okContainer),
            onOkContainer: semantic(base.onOkContainer),
            warn: semantic(base.warn),
            onWarn: semantic(base.onWarn),
            warnContainer: semantic(base.warnContainer),
            onWarnContainer: semantic(base.onWarnContainer)
        )
    }

    // MARK: - Color math (HSV; hues are turns in 0...1)

    /// WCAG 2.1 contrast ratio between two opaque sRGB colors.
    /// `1...21`; 4.5 is the normal-text threshold used by the audit.
    static func contrastRatio(_ foreground: Color, on background: Color) -> Double {
        guard let fg = NSColor(foreground).usingColorSpace(.sRGB),
              let bg = NSColor(background).usingColorSpace(.sRGB) else { return 1 }
        let lighter = max(luminance(fg), luminance(bg))
        let darker = min(luminance(fg), luminance(bg))
        return (lighter + 0.05) / (darker + 0.05)
    }

    /// Pick black or white for a surface whose seed can be any hex.
    /// The maximum of the two WCAG ratios is always at least ~4.5, so
    /// this keeps `onPrimaryContainer` readable where the old tinted
    /// foreground could fall to 1.01:1 on bright seeds.
    private static func bestForeground(on background: Color) -> Color {
        let black = Color.black
        let white = Color.white
        return contrastRatio(black, on: background) >= contrastRatio(white, on: background)
            ? black : white
    }

    private static func luminance(_ color: NSColor) -> Double {
        func channel(_ value: CGFloat) -> Double {
            let v = Double(value)
            return v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * channel(color.redComponent)
            + 0.7152 * channel(color.greenComponent)
            + 0.0722 * channel(color.blueComponent)
    }

    private struct RGB {
        let red: Double
        let green: Double
        let blue: Double
    }

    private static func parse(_ hex: String) -> RGB? {
        guard hex.count == 7, hex.hasPrefix("#"),
              let value = UInt64(hex.dropFirst(), radix: 16),
              hex.dropFirst().allSatisfy({ $0.isHexDigit })
        else { return nil }
        return RGB(
            red: Double((value >> 16) & 0xff) / 255,
            green: Double((value >> 8) & 0xff) / 255,
            blue: Double(value & 0xff) / 255)
    }

    private static func hsb(of rgb: RGB) -> (hue: Double, saturation: Double, brightness: Double) {
        let color = NSColor(srgbRed: rgb.red, green: rgb.green, blue: rgb.blue, alpha: 1)
        var hue: CGFloat = 0
        var saturation: CGFloat = 0
        var brightness: CGFloat = 0
        var alpha: CGFloat = 0
        color.getHue(&hue, saturation: &saturation, brightness: &brightness, alpha: &alpha)
        return (Double(hue), Double(saturation), Double(brightness))
    }

    private static func rotate(_ color: Color, hueDelta: Double, satScale: Double, brightScale: Double) -> Color {
        guard let srgb = NSColor(color).usingColorSpace(.sRGB) else { return color }
        var hue: CGFloat = 0
        var saturation: CGFloat = 0
        var brightness: CGFloat = 0
        var alpha: CGFloat = 0
        srgb.getHue(&hue, saturation: &saturation, brightness: &brightness, alpha: &alpha)
        var rotated = Double(hue) + hueDelta
        rotated -= floor(rotated)
        let result = NSColor(
            hue: CGFloat(rotated),
            saturation: CGFloat(clamp(Double(saturation) * satScale, 0, 1)),
            brightness: CGFloat(clamp(Double(brightness) * brightScale, 0, 1)),
            alpha: alpha)
        return Color(nsColor: result)
    }

    private static func hueDistance(_ a: Double, _ b: Double) -> Double {
        let delta = abs(a - b).truncatingRemainder(dividingBy: 1)
        return min(delta, 1 - delta)
    }

    private static func signedHueDelta(from: Double, to: Double) -> Double {
        var delta = (to - from).truncatingRemainder(dividingBy: 1)
        if delta > 0.5 { delta -= 1 }
        if delta < -0.5 { delta += 1 }
        return delta
    }

    private static func clamp(_ value: Double, _ lower: Double, _ upper: Double) -> Double {
        min(upper, max(lower, value))
    }
}
