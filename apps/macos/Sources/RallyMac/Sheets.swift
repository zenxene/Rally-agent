import SwiftUI

/// Search within the current conversation. Tapping a result closes the
/// sheet, scrolls the message list to it and highlights the message.
struct SearchSheet: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    @Binding var highlightedID: String?
    @State private var query = ""
    @FocusState private var focused: Bool

    private var results: [ChatLine] {
        let messages = sidecar.chatState?.messages ?? []
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !needle.isEmpty else { return messages }
        return messages.filter { $0.text.lowercased().contains(needle) }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(theme.onSurfaceVariant)
                TextField("搜索当前对话…", text: $query)
                    .textFieldStyle(.plain)
                    .font(DesignTokens.fontBodyPlus)
                    .focused($focused)
                Button("完成") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(16)
            Divider().opacity(0.5)
            if results.isEmpty {
                VStack(spacing: DesignTokens.space2) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 28))
                        .foregroundStyle(theme.onSurfaceVariant)
                    Text(query.isEmpty ? "当前对话还没有消息" : "没有匹配的消息")
                        .font(DesignTokens.fontBody)
                        .foregroundStyle(theme.onSurfaceVariant)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(results) { message in
                    Button {
                        highlightedID = message.id
                        dismiss()
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(roleLabel(message.role))
                                .font(DesignTokens.fontCaption.weight(.semibold))
                                .foregroundStyle(theme.onSurfaceVariant)
                            Text(snippet(message.text))
                                .font(DesignTokens.fontBody)
                                .foregroundStyle(theme.onSurface)
                                .lineLimit(3)
                                .multilineTextAlignment(.leading)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .listStyle(.plain)
            }
        }
        .frame(width: 520, height: 440)
        .background(theme.surface)
        .onAppear { focused = true }
    }

    private func roleLabel(_ role: String) -> String {
        switch role {
        case "user": return "你"
        case "system": return "系统"
        default: return sidecar.identityState?["name"]?.stringValue ?? "Rally"
        }
    }

    private func snippet(_ text: String) -> String {
        let flat = text.replacingOccurrences(of: "\n", with: " ")
        return flat.count > 160 ? String(flat.prefix(160)) + "…" : flat
    }
}

/// Settings: appearance and seed switch for real (same AppStorage the main
/// view reads), identity name saved through identity:update.
struct SettingsSheet: View {
    @EnvironmentObject private var sidecar: SidecarManager
    @Environment(\.rallyTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    @Binding var seedPreset: String
    @Binding var themeMode: String
    @Binding var customSeedHex: String
    /// Overrides the sheet dismissal so the same content can host the
    /// macOS Settings scene. In a sheet this stays nil and `dismiss` runs.
    var onClose: (() -> Void)? = nil
    @State private var name = ""
    @State private var customHexDraft = ""
    @State private var saving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Text("设置")
                    .font(DesignTokens.fontTitle)
                Spacer()
                Button("完成") {
                    if let onClose { onClose() } else { dismiss() }
                }
                .keyboardShortcut(.cancelAction)
            }

            section("身份") {
                HStack(spacing: 12) {
                    MascotImage(size: 40, showStatus: false)
                    TextField("名字", text: $name)
                        .textFieldStyle(.plain)
                        .font(DesignTokens.fontBody)
                        .accessibilityLabel("名字")
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(theme.surfaceContainerHigh.opacity(0.6))
                        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
                        // Neutral outline only; no focus emphasis (NO-UI-02).
                        .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusRow)
                            .stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1))
                    Button(saving ? "保存中…" : "保存") {
                        saving = true
                        Task {
                            await sidecar.updateIdentityName(name)
                            saving = false
                        }
                    }
                    .disabled(saving || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                if let model = sidecar.chatState?.model {
                    Text("当前模型：\(model)")
                        .font(DesignTokens.fontCaption)
                        .foregroundStyle(theme.onSurfaceVariant)
                }
            }

            section("外观") {
                Picker("主题模式", selection: $themeMode) {
                    Text("浅色").tag("light")
                    Text("深色").tag("dark")
                    Text("跟随系统").tag("system")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }

            section("主题色") {
                HStack(spacing: 14) {
                    ForEach(seedPresets, id: \.id) { preset in
                        Button {
                            seedPreset = preset.id
                        } label: {
                            VStack(spacing: 6) {
                                Circle()
                                    .fill(Color(hex: preset.hex))
                                    .frame(width: 28, height: 28)
                                    .overlay(Circle().stroke(
                                        seedPreset == preset.id
                                            ? theme.onSurface
                                            : theme.outlineVariant.opacity(0.6),
                                        lineWidth: seedPreset == preset.id ? 2.5 : 1))
                                Text(preset.name)
                                    .font(DesignTokens.fontMicro)
                                    .foregroundStyle(theme.onSurfaceVariant)
                            }
                        }
                        .buttonStyle(.plain)
                        .help(preset.name)
                        .accessibilityLabel("主题色 \(preset.name)")
                    }
                    Button {
                        if let normalized = normalizedHex(customHexDraft) {
                            customSeedHex = normalized
                            seedPreset = CustomSeed.presetID
                        }
                    } label: {
                        VStack(spacing: 6) {
                            Circle()
                                .fill(Color(hex: normalizedHex(customHexDraft)
                                            ?? CustomSeed.defaultHex))
                                .frame(width: 28, height: 28)
                                .overlay(Circle().stroke(
                                    seedPreset == CustomSeed.presetID
                                        ? theme.onSurface
                                        : theme.outlineVariant.opacity(0.6),
                                    lineWidth: seedPreset == CustomSeed.presetID ? 2.5 : 1))
                                .overlay(
                                    Image(systemName: "plus")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(.white.opacity(0.9)))
                            Text("自定义")
                                .font(DesignTokens.fontMicro)
                                .foregroundStyle(theme.onSurfaceVariant)
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(normalizedHex(customHexDraft) == nil)
                    .help("应用自定义主题色")
                    .accessibilityLabel("应用自定义主题色")
                }
                HStack(spacing: 10) {
                    TextField("#RRGGBB", text: $customHexDraft)
                        .textFieldStyle(.plain)
                        .font(DesignTokens.fontMono)
                        .accessibilityLabel("自定义主题色十六进制")
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(theme.surfaceContainerHigh.opacity(0.6))
                        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusRow))
                        .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusRow)
                            .stroke(theme.outlineVariant.opacity(0.5), lineWidth: 1))
                        .frame(width: 130)
                        .onSubmit { applyCustomHex() }
                    Button("应用") { applyCustomHex() }
                        .disabled(normalizedHex(customHexDraft) == nil)
                    if !customHexDraft.isEmpty, normalizedHex(customHexDraft) == nil {
                        Text("格式需为 #RRGGBB")
                            .font(DesignTokens.fontCaption)
                            .foregroundStyle(theme.error)
                    }
                }
                Text("自定义色为近似生成，与原版 HCT 精确生成存在色差；上方预设色为精确值。")
                    .font(DesignTokens.fontCaption)
                    .foregroundStyle(theme.onSurfaceVariant)
            }

            Spacer()
        }
        .padding(24)
        .frame(width: 480, height: 510)
        .background(theme.surface)
        .onAppear {
            name = sidecar.identityState?["name"]?.stringValue ?? "Rally"
            customHexDraft = customSeedHex
        }
    }

    /// Accepts "#RRGGBB" (the original's rule) or a bare "RRGGBB";
    /// returns the canonical "#RRGGBB" uppercase form, nil if invalid.
    private func normalizedHex(_ raw: String) -> String? {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !value.hasPrefix("#") { value = "#" + value }
        guard CustomSeed.isValid(value) else { return nil }
        return "#" + value.dropFirst().uppercased()
    }

    private func applyCustomHex() {
        guard let normalized = normalizedHex(customHexDraft) else { return }
        customSeedHex = normalized
        customHexDraft = normalized
        seedPreset = CustomSeed.presetID
    }

    private func section<Content: View>(_ title: String,
                                        @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(DesignTokens.fontCaption.weight(.semibold))
                .foregroundStyle(theme.onSurfaceVariant)
            content()
        }
    }
}
