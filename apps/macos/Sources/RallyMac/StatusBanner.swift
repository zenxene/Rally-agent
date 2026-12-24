import SwiftUI

/// One visible failure surface for actions that used to fail silently.
/// It floats under the title bar; the close button only hides the current
/// message, and a retry is offered when the sidecar is not running.
struct StatusBanner: View {
    @Environment(\.rallyTheme) private var theme
    let message: String
    let canRetry: Bool
    var onRetry: () -> Void
    var onClose: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(theme.onErrorContainer)
                .font(DesignTokens.fontBody)
            Text(message)
                .font(DesignTokens.fontCaptionPlus)
                .foregroundStyle(theme.onErrorContainer)
                .lineSpacing(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            if canRetry {
                Button("重试连接") { onRetry() }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .frame(width: 20, height: 20)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭错误提示")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(theme.errorContainer)
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusInner))
        .overlay(RoundedRectangle(cornerRadius: DesignTokens.radiusInner)
            .stroke(theme.error.opacity(0.35), lineWidth: 1))
        .shadow(color: .black.opacity(0.14), radius: 10, y: 4)
        .frame(maxWidth: 640)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("操作失败：\(message)")
    }
}
