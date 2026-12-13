import SwiftUI
import AppKit

/// Host for the real macOS Settings scene (⌘,). It shares the same
/// AppStorage keys as ContentView, so changing a value here updates the
/// main window immediately; no second settings model exists.
struct SettingsWindowView: View {
    @AppStorage("rally.seedPreset") private var seedPreset = "mist"
    @AppStorage(CustomSeed.storageKey) private var customSeedHex = CustomSeed.defaultHex
    @AppStorage("rally.themeMode") private var themeMode = "system"
    @Environment(\.colorScheme) private var colorScheme
    @EnvironmentObject private var sidecar: SidecarManager

    private var theme: RallyTheme {
        CustomSeed.resolvedTheme(presetID: seedPreset,
                                 customHex: customSeedHex,
                                 dark: colorScheme == .dark)
    }

    var body: some View {
        SettingsSheet(seedPreset: $seedPreset, themeMode: $themeMode,
                      customSeedHex: $customSeedHex,
                      onClose: { NSApp.keyWindow?.performClose(nil) })
            .environment(\.rallyTheme, theme)
            .environmentObject(sidecar)
    }
}
