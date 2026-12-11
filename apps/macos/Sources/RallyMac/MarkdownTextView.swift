import SwiftUI
import AppKit

// MARK: - Streaming markdown renderer
//
// Renders assistant prose as block-level SwiftUI views fed by
// MarkdownScanner. Only the still-open tail block is re-materialised per
// streaming token; closed prefix blocks keep their value identity, so
// SwiftUI skips their bodies entirely (no re-attributing, no NSTextView
// rewrite, no layout pass). Colours all come from RallyTheme tokens; the
// numeric values mirror the Electron baseline's .rally-markdown CSS.

/// CSS `line-height` equivalents from the baseline bubble (text-sm 14px,
/// leading-relaxed 1.625) and its heading scale (1.35em / 1.2em / 1.1em).
private enum MarkdownMetrics {
    static let bodySize: CGFloat = 14
    static let bodyLineHeight: CGFloat = 14 * 1.625          // 22.75
    static let headingSizes: [Int: CGFloat] = [
        1: 18.9, 2: 16.8, 3: 15.4, 4: 14, 5: 14, 6: 14,
    ]
    static let headingLineFactor: CGFloat = 1.4
    static let codeSize: CGFloat = 12.6                       // 0.9em
    static let codeLineHeight: CGFloat = 12.6 * 1.625
    static let tableSize: CGFloat = 12.6
    static let tableLineHeight: CGFloat = 12.6 * 1.625
    static let blockGap: CGFloat = 10                         // margin-block 0.625rem
    static let headingGap: CGFloat = 6                       // 1rem - blockGap
    static let quoteBorder: CGFloat = 3
    static let quoteIndent: CGFloat = 12.25                  // padding-left 0.875rem
    static let codeHPad: CGFloat = 14                        // padding 1rem
    static let codeVPad: CGFloat = 12.25                     // padding 0.875rem
    static let codeRadius: CGFloat = 12                      // border-radius 0.75rem
    static let listIndent: CGFloat = 21                      // padding-left 1.5rem
    static let listGap: CGFloat = 4                         // li margin-block 0.25rem
    static let markerWidth: CGFloat = 19
    static let tableHPad: CGFloat = 10.5                     // padding 0.75rem
    static let tableVPad: CGFloat = 7                        // padding 0.5rem
    static let tableSpacing: CGFloat = 3                     // border-spacing 3px
    static let tableMinCell: CGFloat = 70                    // min-width 5rem
    static let tableRadius: CGFloat = 8
    static let checkboxSize: CGFloat = 13
}

// MARK: - Attributed-string builder

/// Builds the rich text for one block from the inline tree, applying the
/// baseline's typography: body 14/22.75, headings semibold at 1.4 line
/// height, inline code 0.9em monospaced on the sunken token, links in the
/// accent token with no underline (the original only underlines on hover),
/// footnote references as accent superscripts.
struct MarkdownRichText {
    let theme: RallyTheme
    let font: NSFont
    let color: NSColor
    let lineHeight: CGFloat
    let alignment: NSTextAlignment
    let footnoteNumbers: [String: Int]

    func build(_ inline: [MDInline]) -> NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = lineHeight
        paragraph.maximumLineHeight = lineHeight
        paragraph.alignment = alignment
        let base: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ]
        let result = NSMutableAttributedString()
        append(inline, to: result, base: base)
        return result
    }

    private func append(_ inline: [MDInline], to result: NSMutableAttributedString,
                        base: [NSAttributedString.Key: Any]) {
        for node in inline {
            switch node {
            case .text(let string):
                result.append(NSAttributedString(string: string, attributes: base))

            case .strong(let children):
                var attrs = base
                attrs[.font] = font(from: base, weight: .semibold)
                append(children, to: result, base: attrs)

            case .emphasis(let children):
                var attrs = base
                attrs[.font] = font(from: base, italic: true)
                append(children, to: result, base: attrs)

            case .strike(let children):
                var attrs = base
                attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                append(children, to: result, base: attrs)

            case .code(let string):
                var attrs = base
                attrs[.font] = font(from: base, monospaced: true)
                // Attribute values must be NSColor: a SwiftUI Color crashes
                // AppKit's background paint path.
                attrs[.backgroundColor] = NSColor(theme.surfaceContainerLow)
                result.append(NSAttributedString(string: string, attributes: attrs))

            case .link(let label, let url):
                var attrs = base
                attrs[.foregroundColor] = NSColor(theme.primary)
                attrs[.link] = URL(string: url)
                attrs[.underlineStyle] = 0
                append(label, to: result, base: attrs)

            case .plainLink(let label):
                append(label, to: result, base: base)

            case .image(let alt, let src):
                var attrs = base
                attrs[.foregroundColor] = NSColor(theme.primary)
                attrs[.link] = URL(string: src)
                attrs[.underlineStyle] = 0
                result.append(NSAttributedString(string: alt, attributes: attrs))

            case .footnoteRef(let id):
                guard let number = footnoteNumbers[id] else {
                    // Undefined footnote: keep the literal marker, inert.
                    result.append(NSAttributedString(string: "[^\(id)]", attributes: base))
                    continue
                }
                var attrs = base
                let baseFont = base[.font] as? NSFont ?? font
                attrs[.font] = baseFont.withSize(baseFont.pointSize * 0.75)
                attrs[.foregroundColor] = NSColor(theme.primary)
                attrs[.link] = URL(string: "footnote:\(id)")
                attrs[.underlineStyle] = 0
                attrs[.baselineOffset] = round(baseFont.pointSize * 0.35)
                result.append(NSAttributedString(string: "\(number)", attributes: attrs))
            }
        }
    }

    private func font(from base: [NSAttributedString.Key: Any],
                      weight: NSFont.Weight? = nil,
                      italic: Bool = false,
                      monospaced: Bool = false) -> NSFont {
        guard let baseFont = base[.font] as? NSFont else { return font }
        var descriptor = baseFont.fontDescriptor
        if monospaced, let designed = descriptor.withDesign(.monospaced) {
            descriptor = designed
        }
        if italic {
            var traits = descriptor.symbolicTraits
            traits.insert(.italic)
            descriptor = descriptor.withSymbolicTraits(traits)
        }
        if let weight {
            var traits = descriptor.object(forKey: .traits)
                as? [NSFontDescriptor.TraitKey: Any] ?? [:]
            traits[.weight] = NSNumber(value: weight.rawValue)
            descriptor = descriptor.addingAttributes([.traits: traits])
        }
        return NSFont(descriptor: descriptor, size: baseFont.pointSize) ?? baseFont
    }
}

// MARK: - Block view

/// One markdown block. Conforms to Equatable so SwiftUI skips the body (and
/// the attributed-string build) while the block value, theme or footnote
/// numbering stay unchanged — that is what keeps streaming updates limited
/// to the tail block.
struct MarkdownBlockView: View, Equatable {
    nonisolated let block: MDBlock
    nonisolated let theme: RallyTheme
    nonisolated let footnoteNumbers: [String: Int]
    nonisolated let streamID: String
    nonisolated let containerWidth: CGFloat
    /// Overrides the prose colour inside a blockquote (baseline: muted).
    nonisolated let proseColor: NSColor?
    var onSelection: (String?, CGRect?) -> Void = { _, _ in }
    var onLink: (URL) -> Void = { _ in }
    var onFootnoteRef: (String) -> Void = { _ in }

    nonisolated static func == (left: Self, right: Self) -> Bool {
        guard left.block == right.block,
              left.theme == right.theme,
              left.footnoteNumbers == right.footnoteNumbers,
              left.proseColor == right.proseColor
        else { return false }
        // Column widths depend on the offered width; only tables care.
        if case .table = left.block {
            return left.containerWidth == right.containerWidth
        }
        return true
    }

    private var effectiveColor: NSColor {
        proseColor ?? NSColor(theme.onSurface)
    }

    var body: some View {
        switch block {
        case .heading(let level, let inline):
            let size = MarkdownMetrics.headingSizes[level] ?? 14
            prose(inline,
                  font: .systemFont(ofSize: size, weight: .semibold),
                  lineHeight: size * MarkdownMetrics.headingLineFactor)

        case .paragraph(let inline):
            prose(inline,
                  font: .systemFont(ofSize: MarkdownMetrics.bodySize),
                  lineHeight: MarkdownMetrics.bodyLineHeight)

        case .code(_, let text):
            codeBlock(text)

        case .quote(let inner):
            quote(inner)

        case .list(let list):
            MDListView(list: list,
                       theme: theme,
                       footnoteNumbers: footnoteNumbers,
                       streamID: streamID,
                       proseColor: effectiveColor,
                       onSelection: onSelection,
                       onLink: onLink,
                       onFootnoteRef: onFootnoteRef)
                .equatable()

        case .table(let table):
            MDTableView(table: table,
                        theme: theme,
                        footnoteNumbers: footnoteNumbers,
                        streamID: streamID,
                        availableWidth: containerWidth,
                        proseColor: effectiveColor,
                        onSelection: onSelection,
                        onLink: onLink,
                        onFootnoteRef: onFootnoteRef)
                .equatable()

        case .hr:
            // Baseline hr is an 8px rounded bar on the sunken token, which
            // equals the bubble fill: it reads as breathing room, not a line.
            Capsule()
                .fill(theme.surfaceContainerLow)
                .frame(height: 8)

        case .footnotes(let defs):
            footnoteList(defs)
        }
    }

    // MARK: prose

    private func prose(_ inline: [MDInline], font: NSFont,
                       lineHeight: CGFloat,
                       alignment: NSTextAlignment = .left) -> some View {
        let rich = MarkdownRichText(theme: theme,
                                    font: font,
                                    color: effectiveColor,
                                    lineHeight: lineHeight,
                                    alignment: alignment,
                                    footnoteNumbers: footnoteNumbers)
        let attributed = rich.build(inline)
        return SelectableBlock(text: "",
                               prepared: attributed,
                               preparedKey: preparedKey(for: inline, font: font,
                                                        lineHeight: lineHeight,
                                                        alignment: alignment),
                               linkColor: NSColor(theme.primary),
                               onLinkClick: handleLink,
                               onSelection: onSelection)
    }

    private func preparedKey(for inline: [MDInline], font: NSFont,
                             lineHeight: CGFloat,
                             alignment: NSTextAlignment) -> String {
        "md|\(inline)|\(font.fontName)|\(font.pointSize)|\(lineHeight)|\(alignment.rawValue)"
            + "|\(theme.primary)|\(theme.onSurface)|\(theme.surfaceContainerLow)"
            + "|\(theme.onSurfaceVariant)|\(theme.outline)|\(theme.onPrimary)"
    }

    // MARK: code

    private func codeBlock(_ text: String) -> some View {
        let font = NSFont.monospacedSystemFont(ofSize: MarkdownMetrics.codeSize,
                                               weight: .regular)
        let rich = MarkdownRichText(theme: theme,
                                    font: font,
                                    color: effectiveColor,
                                    lineHeight: MarkdownMetrics.codeLineHeight,
                                    alignment: .left,
                                    footnoteNumbers: [:])
        let attributed = rich.build([.text(text)])
        return ScrollView(.horizontal, showsIndicators: false) {
            SelectableBlock(text: "",
                            prepared: attributed,
                            preparedKey: "code|\(text)|\(theme.primary)|\(theme.surfaceContainerLow)",
                            linkColor: NSColor(theme.primary),
                            onLinkClick: handleLink,
                            onSelection: onSelection)
                .padding(.horizontal, MarkdownMetrics.codeHPad)
                .padding(.vertical, MarkdownMetrics.codeVPad)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.surfaceContainerLow)
        .clipShape(RoundedRectangle(cornerRadius: MarkdownMetrics.codeRadius))
    }

    // MARK: quote

    private func quote(_ inner: [MDBlock]) -> some View {
        HStack(alignment: .top, spacing: 0) {
            Rectangle()
                .fill(Color(nsColor: NSColor(theme.onSurface).withAlphaComponent(0.12)))
                .frame(width: MarkdownMetrics.quoteBorder)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(inner.enumerated()), id: \.offset) { pair in
                    // Baseline margins only apply to direct children of the
                    // markdown root, so quote contents stack flush.
                    MarkdownBlockView(block: pair.element,
                                      theme: theme,
                                      footnoteNumbers: footnoteNumbers,
                                      streamID: streamID,
                                      containerWidth: containerWidth,
                                      proseColor: NSColor(theme.onSurfaceVariant),
                                      onSelection: onSelection,
                                      onLink: onLink,
                                      onFootnoteRef: onFootnoteRef)
                        .equatable()
                }
            }
            .padding(.leading, MarkdownMetrics.quoteIndent)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: footnotes

    private func footnoteList(_ defs: [MDFootnote]) -> some View {
        VStack(alignment: .leading, spacing: MarkdownMetrics.listGap) {
            ForEach(defs, id: \.id) { def in
                HStack(alignment: .top, spacing: 2) {
                    Text("\(footnoteNumbers[def.id] ?? 0).")
                        .font(Font.system(size: MarkdownMetrics.bodySize))
                        .foregroundStyle(Color(nsColor: effectiveColor))
                        .frame(width: MarkdownMetrics.markerWidth, alignment: .trailing)
                    prose(def.content,
                          font: .systemFont(ofSize: MarkdownMetrics.bodySize),
                          lineHeight: MarkdownMetrics.bodyLineHeight)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                // Scroll target for footnote references.
                .id("footnote-\(streamID)-\(def.id)")
            }
        }
        .padding(.leading, MarkdownMetrics.listIndent)
    }

    // MARK: link routing

    private func handleLink(_ url: URL) -> Bool {
        if url.scheme == "footnote" {
            onFootnoteRef(String(url.absoluteString.dropFirst("footnote:".count)))
            return true
        }
        onLink(url)
        return true
    }
}

// MARK: - List

struct MDListView: View, Equatable {
    nonisolated let list: MDList
    nonisolated let theme: RallyTheme
    nonisolated let footnoteNumbers: [String: Int]
    nonisolated let streamID: String
    nonisolated let proseColor: NSColor
    var onSelection: (String?, CGRect?) -> Void = { _, _ in }
    var onLink: (URL) -> Void = { _ in }
    var onFootnoteRef: (String) -> Void = { _ in }

    nonisolated static func == (left: Self, right: Self) -> Bool {
        left.list == right.list && left.theme == right.theme
            && left.footnoteNumbers == right.footnoteNumbers
            && left.proseColor == right.proseColor
    }

    var body: some View {
        VStack(alignment: .leading, spacing: MarkdownMetrics.listGap) {
            ForEach(Array(list.items.enumerated()), id: \.offset) { pair in
                item(pair.element, index: pair.offset + 1)
            }
        }
        .padding(.leading, MarkdownMetrics.listIndent)
    }

    @ViewBuilder
    private func item(_ item: MDListItem, index: Int) -> some View {
        if let task = item.task {
            // Task items drop the bullet (baseline list-style: none) and
            // lead with the read-only checkbox at the content edge.
            HStack(alignment: .top, spacing: 8) {
                ReadOnlyCheckbox(checked: task == .done, theme: theme)
                    .padding(.top, 5)
                itemBody(item)
            }
        } else {
            HStack(alignment: .top, spacing: 2) {
                marker(index: index)
                    .frame(width: MarkdownMetrics.markerWidth, alignment: .trailing)
                itemBody(item)
            }
        }
    }

    @ViewBuilder
    private func marker(index: Int) -> some View {
        if list.ordered {
            Text("\(index).")
                .font(Font.system(size: MarkdownMetrics.bodySize))
                .foregroundStyle(Color(nsColor: proseColor))
                .lineLimit(1)
                .padding(.top, 1)
        } else {
            Circle()
                .fill(Color(nsColor: proseColor))
                .frame(width: 6, height: 6)
                .padding(.top, 8)
        }
    }

    private func itemBody(_ item: MDListItem) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            let rich = MarkdownRichText(theme: theme,
                                        font: .systemFont(ofSize: MarkdownMetrics.bodySize),
                                        color: proseColor,
                                        lineHeight: MarkdownMetrics.bodyLineHeight,
                                        alignment: .left,
                                        footnoteNumbers: footnoteNumbers)
            SelectableBlock(text: "",
                            prepared: rich.build(item.content),
                            preparedKey: "li|\(item.content)|\(theme.primary)|\(theme.onSurface)|\(proseColor)",
                            linkColor: NSColor(theme.primary),
                            onLinkClick: { url in
                                if url.scheme == "footnote" {
                                    onFootnoteRef(String(url.absoluteString.dropFirst("footnote:".count)))
                                    return true
                                }
                                onLink(url)
                                return true
                            },
                            onSelection: onSelection)
            if let sublist = item.sublist {
                MDListView(list: sublist,
                           theme: theme,
                           footnoteNumbers: footnoteNumbers,
                           streamID: streamID,
                           proseColor: proseColor,
                           onSelection: onSelection,
                           onLink: onLink,
                           onFootnoteRef: onFootnoteRef)
                    .equatable()
            }
        }
    }
}

/// Read-only checkbox matching the baseline's Chromium default: 13pt box,
/// outline token border, accent token fill and white check when checked.
struct ReadOnlyCheckbox: View {
    let checked: Bool
    let theme: RallyTheme

    var body: some View {
        RoundedRectangle(cornerRadius: 2.5)
            .strokeBorder(theme.outline, lineWidth: 1)
            .background {
                RoundedRectangle(cornerRadius: 2.5)
                    .fill(checked ? theme.primary : Color.clear)
            }
            .overlay {
                if checked {
                    Image(systemName: "checkmark")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(theme.onPrimary)
                }
            }
            .frame(width: MarkdownMetrics.checkboxSize,
                   height: MarkdownMetrics.checkboxSize)
    }
}

// MARK: - Table

/// GFM table with the baseline's look: separate borders with 3px spacing,
/// 8pt-radius cells on the sunken token, 0.9em type, per-column alignment,
/// min-width 70pt cells and horizontal scrolling when the natural width
/// exceeds the bubble. Column widths scale to fill the offered width like
/// the baseline's `width: 100%`.
struct MDTableView: View, Equatable {
    nonisolated let table: MDTable
    nonisolated let theme: RallyTheme
    nonisolated let footnoteNumbers: [String: Int]
    nonisolated let streamID: String
    nonisolated let availableWidth: CGFloat
    nonisolated let proseColor: NSColor
    var onSelection: (String?, CGRect?) -> Void = { _, _ in }
    var onLink: (URL) -> Void = { _ in }
    var onFootnoteRef: (String) -> Void = { _ in }

    nonisolated static func == (left: Self, right: Self) -> Bool {
        left.table == right.table && left.theme == right.theme
            && left.footnoteNumbers == right.footnoteNumbers
            && left.availableWidth == right.availableWidth
            && left.proseColor == right.proseColor
    }

    private var columns: Int { max(table.aligns.count, 1) }

    var body: some View {
        let layout = computeLayout()
        return ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: MarkdownMetrics.tableSpacing) {
                row(table.header, bold: true, height: layout.headerHeight, widths: layout.widths)
                ForEach(Array(table.rows.enumerated()), id: \.offset) { pair in
                    row(pair.element, bold: false,
                        height: layout.heights[pair.offset], widths: layout.widths)
                }
            }
            .frame(minWidth: availableWidth > 0 ? availableWidth : nil)
        }
    }

    // MARK: layout maths

    private struct TableLayout {
        var widths: [CGFloat]
        var headerHeight: CGFloat
        var heights: [CGFloat]
    }

    private func rich(_ bold: Bool) -> MarkdownRichText {
        MarkdownRichText(theme: theme,
                         font: .systemFont(ofSize: MarkdownMetrics.tableSize,
                                           weight: bold ? .semibold : .regular),
                         color: proseColor,
                         lineHeight: MarkdownMetrics.tableLineHeight,
                         alignment: .left,
                         footnoteNumbers: footnoteNumbers)
    }

    private func naturalWidth(_ inline: [MDInline], bold: Bool) -> CGFloat {
        let attributed = rich(bold).build(inline)
        let rect = attributed.boundingRect(
            with: NSSize(width: CGFloat.greatestFiniteMagnitude,
                         height: CGFloat.greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading])
        return max(ceil(rect.width) + MarkdownMetrics.tableHPad * 2,
                   MarkdownMetrics.tableMinCell)
    }

    private func cellHeight(_ cells: [[MDInline]], widths: [CGFloat], bold: Bool) -> CGFloat {
        var height: CGFloat = 0
        let builder = rich(bold)
        for column in 0..<min(cells.count, columns) {
            let attributed = builder.build(cells[column])
            let inner = max(widths[column] - MarkdownMetrics.tableHPad * 2, 10)
            let rect = attributed.boundingRect(
                with: NSSize(width: inner, height: .greatestFiniteMagnitude),
                options: [.usesLineFragmentOrigin, .usesFontLeading])
            height = max(height, ceil(rect.height))
        }
        return height + MarkdownMetrics.tableVPad * 2
    }

    private func computeLayout() -> TableLayout {
        let count = columns
        var widths = (0..<count).map { column in
            var width = naturalWidth(column < table.header.count ? table.header[column] : [],
                                     bold: true)
            for rowCells in table.rows where column < rowCells.count {
                width = max(width, naturalWidth(rowCells[column], bold: false))
            }
            return width
        }
        let gaps = MarkdownMetrics.tableSpacing * CGFloat(max(count - 1, 0))
        let contentWidth = widths.reduce(0, +) + gaps
        if availableWidth > 0, contentWidth < availableWidth, contentWidth > 0 {
            // Baseline `width: 100%` distributes the spare space by share.
            let spare = availableWidth - contentWidth
            let base = widths.reduce(0, +)
            widths = widths.map { $0 + spare * $0 / base }
        }
        let headerHeight = cellHeight(table.header, widths: widths, bold: true)
        let heights = table.rows.map { cellHeight($0, widths: widths, bold: false) }
        return TableLayout(widths: widths, headerHeight: headerHeight, heights: heights)
    }

    // MARK: rows

    @ViewBuilder
    private func row(_ cells: [[MDInline]], bold: Bool, height: CGFloat,
                     widths: [CGFloat]) -> some View {
        let columnIndices: [Int] = (0..<columns).map { $0 }
        let alignments: [NSTextAlignment] = table.aligns.map { align in
            switch align {
            case .center: return .center
            case .right: return .right
            default: return .left
            }
        }
        HStack(alignment: .top, spacing: MarkdownMetrics.tableSpacing) {
            ForEach(columnIndices, id: \.self) { column in
                let inline = column < cells.count ? cells[column] : []
                let alignment = column < alignments.count ? alignments[column] : .left
                let builder = MarkdownRichText(theme: theme,
                                               font: .systemFont(ofSize: MarkdownMetrics.tableSize,
                                                                 weight: bold ? .semibold : .regular),
                                               color: proseColor,
                                               lineHeight: MarkdownMetrics.tableLineHeight,
                                               alignment: alignment,
                                               footnoteNumbers: footnoteNumbers)
                SelectableBlock(text: "",
                                prepared: builder.build(inline),
                                preparedKey: "td|\(inline)|\(bold)|\(alignment.rawValue)"
                                    + "|\(theme.primary)|\(theme.onSurface)|\(proseColor)",
                                linkColor: NSColor(theme.primary),
                                onLinkClick: { url in
                                    if url.scheme == "footnote" {
                                        onFootnoteRef(String(url.absoluteString.dropFirst("footnote:".count)))
                                        return true
                                    }
                                    onLink(url)
                                    return true
                                },
                                onSelection: onSelection)
                    .padding(.horizontal, MarkdownMetrics.tableHPad)
                    .padding(.vertical, MarkdownMetrics.tableVPad)
                    .frame(width: widths[column], height: height, alignment: .topLeading)
                    .background(theme.surfaceContainerLow)
                    .clipShape(RoundedRectangle(cornerRadius: MarkdownMetrics.tableRadius))
            }
        }
    }
}

// MARK: - Root view

struct MarkdownText: View {
    @Environment(\.rallyTheme) private var theme
    nonisolated let text: String
    /// Stable identity of this message's text block; keys the incremental
    /// parse cache so streaming resumes from the last complete line.
    nonisolated let streamID: String
    var onSelection: (String?, CGRect?) -> Void = { _, _ in }
    var onLink: (URL) -> Void = { _ in }
    var onFootnoteRef: (String) -> Void = { _ in }

    @State private var containerWidth: CGFloat = 0

    init(text: String,
         streamID: String = "",
         onSelection: @escaping (String?, CGRect?) -> Void = { _, _ in },
         onLink: @escaping (URL) -> Void = { _ in },
         onFootnoteRef: @escaping (String) -> Void = { _ in }) {
        self.text = text
        self.streamID = streamID
        self.onSelection = onSelection
        self.onLink = onLink
        self.onFootnoteRef = onFootnoteRef
    }

    var body: some View {
        let blocks = parsedBlocks
        let numbers = Self.footnoteNumbers(in: blocks)
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { pair in
                MarkdownBlockView(block: pair.element,
                                  theme: theme,
                                  footnoteNumbers: numbers,
                                  streamID: streamID,
                                  containerWidth: containerWidth,
                                  proseColor: nil,
                                  onSelection: onSelection,
                                  onLink: onLink,
                                  onFootnoteRef: onFootnoteRef)
                    .equatable()
                    // Baseline block margins: 10pt below every direct child,
                    // headings add 6pt on top of that (1rem collapses with
                    // the previous sibling's margin in CSS).
                    .padding(.bottom, pair.offset == blocks.count - 1 ? 0
                             : MarkdownMetrics.blockGap)
                    .padding(.top, pair.offset > 0 && pair.element.isHeading
                             ? MarkdownMetrics.headingGap : 0)
            }
        }
        .background {
            GeometryReader { proxy in
                Color.clear
                    .onAppear { containerWidth = proxy.size.width }
                    .onChange(of: proxy.size) { _, value in
                        containerWidth = value.width
                    }
            }
        }
    }

    // MARK: incremental parsing

    private var parsedBlocks: [MDBlock] {
        MarkdownStreamStore.blocks(for: text, key: streamID.isEmpty ? nil : streamID)
    }

    // MARK: footnote numbering (first-reference order, like GFM)

    static func footnoteNumbers(in blocks: [MDBlock]) -> [String: Int] {
        var numbers: [String: Int] = [:]
        var next = 1
        func walkInline(_ inline: [MDInline]) {
            for node in inline {
                switch node {
                case .footnoteRef(let id):
                    if numbers[id] == nil {
                        numbers[id] = next
                        next += 1
                    }
                case .strong(let children), .emphasis(let children),
                     .strike(let children), .plainLink(let children):
                    walkInline(children)
                case .link(let label, _):
                    walkInline(label)
                default:
                    break
                }
            }
        }
        func walkBlocks(_ blocks: [MDBlock]) {
            for block in blocks {
                switch block {
                case .heading(_, let inline), .paragraph(let inline):
                    walkInline(inline)
                case .quote(let inner):
                    walkBlocks(inner)
                case .list(let list):
                    for item in list.items {
                        walkInline(item.content)
                        if let sub = item.sublist {
                            walkBlocks([.list(sub)])
                        }
                    }
                case .table(let table):
                    for cell in table.header { walkInline(cell) }
                    for row in table.rows {
                        for cell in row { walkInline(cell) }
                    }
                case .code, .hr, .footnotes:
                    break
                }
            }
        }
        walkBlocks(blocks)
        return numbers
    }
}

// MARK: - Incremental parse store

/// Streaming parse cache. For a keyed stream whose new text extends the
/// cached prefix, only the lines after the last complete line are fed to the
/// cached scanner; the stable prefix keeps its materialised blocks. A text
/// that does not extend the prefix (history reload, edit) falls back to a
/// full parse and replaces the entry. Exposed as a type of its own so tests
/// can assert incremental results equal fresh parses at every cut.
@MainActor enum MarkdownStreamStore {
    private struct Entry {
        var consumed: String
        var scanner: MarkdownScanner
    }

    private static var entries: [String: Entry] = [:]
    private static var order: [String] = []

    static func blocks(for text: String, key: String?) -> [MDBlock] {
        guard let key else { return freshParse(text, storing: nil) }
        if var entry = entries[key], text.hasPrefix(entry.consumed) {
            var scanner = entry.scanner
            let rest = text.dropFirst(entry.consumed.count)
            guard let lastNewline = rest.lastIndex(of: "\n") else {
                // Still inside the previous partial line: feed it for this
                // render only; the cached state stays at the line boundary.
                if !rest.isEmpty {
                    scanner.feed(String(rest))
                }
                return scanner.render()
            }
            let complete = rest[...lastNewline]
            for line in lines(in: complete) {
                scanner.feed(line)
            }
            var tail = scanner
            let partial = String(rest[rest.index(after: lastNewline)...])
            if !partial.isEmpty {
                tail.feed(partial)
            }
            entry = Entry(consumed: entry.consumed + String(complete),
                          scanner: scanner)
            entries[key] = entry
            touch(key)
            return tail.render()
        }
        let blocks = freshParse(text, storing: key)
        return blocks
    }

    private static func freshParse(_ text: String,
                                   storing key: String?) -> [MDBlock] {
        var scanner = MarkdownScanner()
        if let lastNewline = text.lastIndex(of: "\n") {
            for line in lines(in: text[...lastNewline]) {
                scanner.feed(line)
            }
            var tail = scanner
            let partial = String(text[text.index(after: lastNewline)...])
            if !partial.isEmpty {
                tail.feed(partial)
            }
            if let key {
                // Cache stops at the line boundary; the partial tail line is
                // re-fed on the next update.
                entries[key] = Entry(consumed: String(text[...lastNewline]),
                                     scanner: scanner)
                touch(key)
            }
            return tail.render()
        }
        if !text.isEmpty {
            scanner.feed(text)
        }
        if let key {
            // Single line with no newline yet: nothing is complete, so the
            // next update re-feeds from an empty scanner.
            entries[key] = Entry(consumed: "", scanner: MarkdownScanner())
            touch(key)
        }
        return scanner.render()
    }

    private static func lines(in slice: Substring) -> [String] {
        var lines = slice.split(separator: "\n", omittingEmptySubsequences: false)
            .map(String.init)
        // A trailing newline does not start another line.
        if lines.last == "" {
            lines.removeLast()
        }
        return lines
    }

    private static func touch(_ key: String) {
        order.removeAll { $0 == key }
        order.append(key)
        if order.count > 300 {
            for stale in order.prefix(100) {
                entries.removeValue(forKey: stale)
            }
            order.removeFirst(100)
        }
    }
}

extension MDBlock {
    var isHeading: Bool {
        if case .heading = self { return true }
        return false
    }
}

extension MarkdownText: Equatable {
    nonisolated static func == (left: MarkdownText, right: MarkdownText) -> Bool {
        left.text == right.text && left.streamID == right.streamID
    }
}
