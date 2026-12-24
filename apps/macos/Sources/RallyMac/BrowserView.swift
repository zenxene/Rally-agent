import SwiftUI
import AppKit
import WebKit

/// Browser tool page (P1): address bar + WKWebView. Accepts full URLs,
/// localhost / LAN services (http) and bare domains (https); anything
/// else is treated as a web search. Start page mirrors the original
/// "打开网页或本地服务" empty state with local-service shortcuts.
@MainActor
final class BrowserModel: ObservableObject {
    @Published var addressText = ""
    @Published var currentURL: URL?
    @Published var canGoBack = false
    @Published var canGoForward = false
    @Published var isLoading = false
    weak var webView: WKWebView?

    func load(_ raw: String) {
        guard let url = Self.normalise(raw) else { return }
        addressText = url.absoluteString
        currentURL = url
        webView?.load(URLRequest(url: url))
    }

    func goHome() {
        webView?.stopLoading()
        currentURL = nil
        addressText = ""
        canGoBack = false
        canGoForward = false
        isLoading = false
    }

    func openExternally() {
        guard let url = currentURL ?? webView?.url else { return }
        NSWorkspace.shared.open(url)
    }

    static func normalise(_ raw: String) -> URL? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if text.contains("://") {
            return URL(string: text)
        }
        let lower = text.lowercased()
        let isLocal = lower.hasPrefix("localhost")
            || lower.hasPrefix("127.0.0.1")
            || lower.hasPrefix("0.0.0.0")
            || lower.hasPrefix("192.168.")
            || lower.hasPrefix("10.")
            || lower.hasPrefix("[::1]")
        if isLocal {
            return URL(string: "http://" + text)
        }
        // Bare domain: no spaces and a dot in the host part.
        let host = text.split(separator: "/").first.map(String.init) ?? text
        if !text.contains(" "), host.contains(".") {
            return URL(string: "https://" + text)
        }
        let query = text.addingPercentEncoding(
            withAllowedCharacters: .urlQueryAllowed) ?? text
        return URL(string: "https://www.bing.com/search?q=" + query)
    }
}

struct BrowserView: View {
    @Environment(\.rallyTheme) private var theme
    @EnvironmentObject private var store: WorkSurfaceStore
    @StateObject private var model = BrowserModel()
    @FocusState private var addressFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Divider().opacity(0.5)
            ZStack {
                WebViewRepresentable(model: model)
                    .opacity(model.currentURL == nil ? 0 : 1)
                if model.currentURL == nil {
                    startPage
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        // Message links park their URL in the store; consume it whether the
        // tab is mounting right now or was already open.
        .onAppear { consumePendingURL() }
        .onChange(of: store.pendingURL) { _, _ in consumePendingURL() }
    }

    private func consumePendingURL() {
        guard let url = store.pendingURL else { return }
        store.pendingURL = nil
        model.load(url.absoluteString)
    }

    private var toolbar: some View {
        HStack(spacing: 6) {
            navButton("chevron.left", help: "后退", enabled: model.canGoBack) {
                model.webView?.goBack()
            }
            navButton("chevron.right", help: "前进", enabled: model.canGoForward) {
                model.webView?.goForward()
            }
            navButton(model.isLoading ? "xmark" : "arrow.clockwise",
                      help: model.isLoading ? "停止加载" : "刷新",
                      enabled: model.currentURL != nil) {
                if model.isLoading {
                    model.webView?.stopLoading()
                } else {
                    model.webView?.reload()
                }
            }
            navButton("house", help: "主页", enabled: model.currentURL != nil) {
                model.goHome()
            }
            HStack(spacing: 6) {
                Image(systemName: model.currentURL == nil ? "magnifyingglass" : "lock.fill")
                    .font(DesignTokens.fontMicro)
                    .foregroundStyle(theme.onSurfaceVariant)
                TextField("输入网址、localhost 或搜索…", text: $model.addressText)
                    .textFieldStyle(.plain)
                    .font(DesignTokens.fontLabel)
                    .focused($addressFocused)
                    .onSubmit { model.load(model.addressText) }
                if model.isLoading {
                    ProgressView().controlSize(.small)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(theme.surfaceContainerHigh.opacity(0.92))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(theme.outlineVariant.opacity(0.4), lineWidth: 1))
            navButton("arrow.up.forward.app", help: "在默认浏览器打开",
                      enabled: model.currentURL != nil) {
                model.openExternally()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private func navButton(_ icon: String, help: String, enabled: Bool,
                           action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(DesignTokens.fontCaption.weight(.medium))
                .foregroundStyle(enabled ? theme.onSurfaceVariant
                                         : theme.onSurfaceVariant.opacity(0.35))
                .frame(width: 28, height: 28)
                .background(theme.surfaceContainerHigh.opacity(0.7))
                .clipShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .help(help)
    }

    private var startPage: some View {
        VStack(spacing: DesignTokens.space3) {
            Image(systemName: "globe")
                .font(.system(size: 40))
                .foregroundStyle(theme.primary)
            Text("打开网页或本地服务")
                .font(DesignTokens.fontTitle)
            Text("在上方地址栏输入网址、localhost 端口，或直接搜索。")
                .font(DesignTokens.fontBody)
                .foregroundStyle(theme.onSurfaceVariant)
            HStack(spacing: 8) {
                ForEach(["localhost:3000", "localhost:5173", "localhost:8080"],
                        id: \.self) { shortcut in
                    Button(shortcut) { model.load(shortcut) }
                        .font(DesignTokens.fontMono)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(theme.surfaceContainerHigh.opacity(0.92))
                        .clipShape(Capsule())
                        .buttonStyle(.plain)
                        .help("打开 \(shortcut)")
                }
            }
            .padding(.top, 6)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct WebViewRepresentable: NSViewRepresentable {
    let model: BrowserModel

    func makeCoordinator() -> Coordinator { Coordinator(model: model) }

    func makeNSView(context: Context) -> WKWebView {
        let webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        model.webView = webView
        if let url = model.currentURL {
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        model.webView = webView
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        let model: BrowserModel
        init(model: BrowserModel) { self.model = model }

        func webView(_ webView: WKWebView,
                     didStartProvisionalNavigation navigation: WKNavigation!) {
            model.isLoading = true
            sync(webView)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            model.isLoading = false
            sync(webView)
        }

        func webView(_ webView: WKWebView,
                     didFail navigation: WKNavigation!, withError error: Error) {
            model.isLoading = false
            sync(webView)
        }

        func webView(_ webView: WKWebView,
                     didFailProvisionalNavigation navigation: WKNavigation!,
                     withError error: Error) {
            model.isLoading = false
            sync(webView)
        }

        private func sync(_ webView: WKWebView) {
            model.canGoBack = webView.canGoBack
            model.canGoForward = webView.canGoForward
            if let url = webView.url {
                model.currentURL = url
                model.addressText = url.absoluteString
            }
        }
    }
}
