import Foundation

// MARK: - Streaming markdown parser
//
// Block-level line scanner with two properties the chat area needs:
// 1. GFM coverage aligned with the Electron baseline (react-markdown +
//    remark-gfm): headings, paragraphs, fenced code, blockquotes, nested
//    ordered/unordered lists, task lists, tables with alignment, rules,
//    footnotes, strikethrough and links with the original URL allowlist.
// 2. Incremental updates: the scanner consumes only the lines that arrived
//    since the last complete line, keeps closed blocks as cached values and
//    re-materialises only the still-open tail block, so a streaming token
//    never reparses the stable prefix.

// MARK: Inline model

enum MDTaskState: Equatable, Sendable {
    case todo
    case done
}

indirect enum MDInline: Equatable, Sendable {
    case text(String)
    case strong([MDInline])
    case emphasis([MDInline])
    case strike([MDInline])
    case code(String)
    /// Label styled as a link and actionable (absolute http/https only).
    case link(label: [MDInline], url: String)
    /// Bracketed text that fails the allowlist: rendered inert, like the
    /// baseline's <span>{children}</span>.
    case plainLink(label: [MDInline])
    /// Image whose src passes the allowlist: baseline renders a button with
    /// the alt text that opens the embedded browser.
    case image(alt: String, src: String)
    case footnoteRef(String)
}

// MARK: Block model

struct MDListItem: Equatable, Sendable {
    var task: MDTaskState?
    var content: [MDInline]
    var sublist: MDList?
}

struct MDList: Equatable, Sendable {
    var ordered: Bool
    var items: [MDListItem]
}

enum MDAlign: Equatable, Sendable {
    case left, center, right, none
}

struct MDTable: Equatable, Sendable {
    var header: [[MDInline]]
    var aligns: [MDAlign]
    var rows: [[[MDInline]]]
}

struct MDFootnote: Equatable, Sendable {
    var id: String
    var content: [MDInline]
}

indirect enum MDBlock: Equatable, Sendable {
    case heading(level: Int, inline: [MDInline])
    case paragraph([MDInline])
    case code(language: String?, text: String)
    case quote([MDBlock])
    case list(MDList)
    case table(MDTable)
    case hr
    /// Rendered as a numbered list after the body, baseline footnotes style.
    case footnotes([MDFootnote])
}

// MARK: URL allowlist (mirrors src/shared/browser.ts httpAddress)

enum MarkdownURL {
    /// Absolute http/https without embedded credentials, bounded length —
    /// everything else is inert text in the baseline too.
    static func actionable(_ raw: String) -> String? {
        guard raw.count <= 16384, let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              url.user == nil, url.password == nil
        else { return nil }
        return url.absoluteString
    }
}

// MARK: Inline parsing

enum MarkdownInlineParser {
    static func parse(_ source: String) -> [MDInline] {
        var parser = Parser(source)
        return parser.run()
    }

    private struct Parser {
        let source: String
        var index: String.Index

        init(_ source: String) {
            self.source = source
            self.index = source.startIndex
        }

        var atEnd: Bool { index >= source.endIndex }

        /// Character at `offset` positions ahead (1 = the next character,
        /// 0 = the current one).
        func peek(_ offset: Int = 1) -> Character? {
            var i = index
            for _ in 0..<offset {
                guard i < source.endIndex else { return nil }
                i = source.index(after: i)
            }
            return i < source.endIndex ? source[i] : nil
        }

        mutating func advance(_ count: Int = 1) {
            for _ in 0..<count where !atEnd {
                index = source.index(after: index)
            }
        }

        mutating func run() -> [MDInline] {
            var out: [MDInline] = []
            var text = ""
            func flush() {
                if !text.isEmpty {
                    out.append(.text(text))
                    text = ""
                }
            }
            while !atEnd {
                let char = source[index]
                if char == "`" {
                    if let span = consumeCodeSpan() {
                        flush()
                        out.append(.code(span))
                        continue
                    }
                    text.append(char)
                    advance()
                    continue
                }
                if char == "!" && peek() == "[" {
                    if let image = consumeImage() {
                        flush()
                        out.append(image)
                        continue
                    }
                    text.append(char)
                    advance()
                    continue
                }
                if char == "[" {
                    if peek() == "^", let ref = consumeFootnoteRef() {
                        flush()
                        out.append(ref)
                        continue
                    }
                    if let link = consumeLink() {
                        flush()
                        out.append(link)
                        continue
                    }
                    text.append(char)
                    advance()
                    continue
                }
                if char == "~" && peek() == "~", let node = consumeStrike() {
                    flush()
                    out.append(node)
                    continue
                }
                if char == "*" || char == "_", let node = consumeEmphasis() {
                    flush()
                    out.append(node)
                    continue
                }
                if char == "<", let link = consumeBracketAutolink() {
                    flush()
                    out.append(link)
                    continue
                }
                if let link = consumeBareURL() {
                    flush()
                    out.append(link)
                    continue
                }
                text.append(char)
                advance()
            }
            flush()
            return out
        }

        // MARK: code span

        mutating func consumeCodeSpan() -> String? {
            let start = index
            var openRun = 0
            while index < source.endIndex, source[index] == "`" {
                openRun += 1
                index = source.index(after: index)
            }
            guard openRun > 0 else { return nil }
            var j = index
            while j < source.endIndex {
                if source[j] == "`" {
                    var closeRun = 0
                    var k = j
                    while k < source.endIndex, source[k] == "`" {
                        closeRun += 1
                        k = source.index(after: k)
                    }
                    if closeRun == openRun {
                        let content = String(source[index..<j])
                        index = k
                        // CommonMark: strip one space when both sides carry one.
                        if content.count > 2, content.hasPrefix(" "), content.hasSuffix(" "),
                           !content.allSatisfy({ $0 == " " }) {
                            return String(content.dropFirst().dropLast())
                        }
                        return content
                    }
                    j = k
                    continue
                }
                j = source.index(after: j)
            }
            index = start
            return nil
        }

        // MARK: image / link / footnote

        mutating func consumeImage() -> MDInline? {
            guard source[index] == "!" else { return nil }
            let start = index
            index = source.index(after: index)
            guard index < source.endIndex, source[index] == "[" else {
                index = start
                return nil
            }
            index = source.index(after: index)
            guard let label = consumeBracketedLabel() else {
                index = start
                return nil
            }
            guard index < source.endIndex, source[index] == "(",
                  let dest = consumeDestination() else {
                index = start
                return nil
            }
            let alt = plainText(of: label)
            if let url = MarkdownURL.actionable(dest) {
                return .image(alt: alt, src: url)
            }
            // Inert baseline: the alt text (or a generic label) as plain text.
            return .text(alt.isEmpty ? "图片" : alt)
        }

        mutating func consumeLink() -> MDInline? {
            let start = index
            guard source[index] == "[" else { return nil }
            index = source.index(after: index)
            guard let label = consumeBracketedLabel() else {
                index = start
                return nil
            }
            guard index < source.endIndex, source[index] == "(",
                  let dest = consumeDestination() else {
                index = start
                return nil
            }
            if let url = MarkdownURL.actionable(dest) {
                return .link(label: label, url: url)
            }
            return .plainLink(label: label)
        }

        /// Consumes `[...]` with the cursor just after `[`; leaves the cursor
        /// right after `]`.
        mutating func consumeBracketedLabel() -> [MDInline]? {
            var depth = 1
            var text = ""
            while !atEnd {
                let char = source[index]
                if char == "\\" {
                    text.append(char)
                    index = source.index(after: index)
                    if !atEnd {
                        text.append(source[index])
                        index = source.index(after: index)
                    }
                    continue
                }
                if char == "[" {
                    depth += 1
                } else if char == "]" {
                    depth -= 1
                    if depth == 0 {
                        index = source.index(after: index)
                        return MarkdownInlineParser.parse(text)
                    }
                }
                text.append(char)
                index = source.index(after: index)
            }
            return nil
        }

        /// Consumes `(dest "title")` with the cursor on `(`.
        mutating func consumeDestination() -> String? {
            guard source[index] == "(" else { return nil }
            index = source.index(after: index)
            var dest = ""
            var depth = 1
            while !atEnd {
                let char = source[index]
                if char == "\\" {
                    index = source.index(after: index)
                    if !atEnd {
                        dest.append(source[index])
                        index = source.index(after: index)
                    }
                    continue
                }
                if char == "(" {
                    depth += 1
                } else if char == ")" {
                    depth -= 1
                    if depth == 0 {
                        index = source.index(after: index)
                        return destinationValue(dest)
                    }
                }
                dest.append(char)
                index = source.index(after: index)
            }
            return nil
        }

        /// `<https://x>` or `https://x "title"` → first token.
        func destinationValue(_ raw: String) -> String {
            let trimmed = raw.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("<"), trimmed.hasSuffix(">"), trimmed.count >= 2 {
                return String(trimmed.dropFirst().dropLast())
            }
            if let space = trimmed.firstIndex(where: { $0 == " " || $0 == "\t" }) {
                return String(trimmed[..<space])
            }
            return trimmed
        }

        mutating func consumeFootnoteRef() -> MDInline? {
            let start = index
            index = source.index(after: index) // "["
            guard index < source.endIndex, source[index] == "^" else {
                index = start
                return nil
            }
            index = source.index(after: index)
            var id = ""
            while index < source.endIndex,
                  source[index] != "]", source[index] != "[",
                  source[index] != " ", source[index] != "\n" {
                id.append(source[index])
                index = source.index(after: index)
            }
            guard !id.isEmpty, index < source.endIndex, source[index] == "]" else {
                index = start
                return nil
            }
            index = source.index(after: index)
            return .footnoteRef(id)
        }

        // MARK: emphasis / strike

        mutating func consumeEmphasis() -> MDInline? {
            let char = source[index]
            guard char == "*" || char == "_" else { return nil }
            let start = index
            var openRun = 0
            while index < source.endIndex, source[index] == char {
                openRun += 1
                index = source.index(after: index)
            }
            guard openRun <= 3 else {
                // Longer runs render literally (CommonMark delimiter cap).
                index = start
                return nil
            }
            // Word-boundary rule: `_` inside snake_case stays literal.
            if char == "_", openRun == 1, let previous = previousCharacter(),
               previous.isLetter || previous.isNumber {
                index = start
                index = source.index(after: index)
                return nil
            }
            guard let closeRange = findClosingRun(of: char, length: openRun) else {
                // Unclosed: keep the delimiters as literal text.
                index = start
                return nil
            }
            let inner = String(source[index..<closeRange.lowerBound])
            index = closeRange.upperBound
            if char == "_", openRun == 1, let next = peek(0),
               next.isLetter || next.isNumber {
                // `_` must close on a word boundary too.
                return .text(String(repeating: char, count: openRun) + inner)
            }
            let parsed = MarkdownInlineParser.parse(inner)
            switch openRun {
            case 1: return .emphasis(parsed)
            case 2: return .strong(parsed)
            default: return .strong([.emphasis(parsed)])
            }
        }

        mutating func consumeStrike() -> MDInline? {
            let start = index
            index = source.index(after: index)
            index = source.index(after: index) // "~~"
            guard let closeRange = findClosingRun(of: "~", length: 2) else {
                index = start
                return nil
            }
            let inner = String(source[index..<closeRange.lowerBound])
            index = closeRange.upperBound
            return .strike(MarkdownInlineParser.parse(inner))
        }

        /// Finds the next closing delimiter run of exactly `length` chars.
        func findClosingRun(of char: Character, length: Int) -> Range<String.Index>? {
            var i = index
            while i < source.endIndex {
                if source[i] == char {
                    var run = 0
                    var j = i
                    while j < source.endIndex, source[j] == char {
                        run += 1
                        j = source.index(after: j)
                    }
                    if run == length {
                        return i..<j
                    }
                    i = j
                    continue
                }
                i = source.index(after: i)
            }
            return nil
        }

        // MARK: autolinks

        mutating func consumeBracketAutolink() -> MDInline? {
            let start = index
            index = source.index(after: index) // "<"
            var body = ""
            while index < source.endIndex, source[index] != ">" {
                if source[index] == "\n" {
                    index = start
                    return nil
                }
                body.append(source[index])
                index = source.index(after: index)
            }
            guard index < source.endIndex else {
                index = start
                return nil
            }
            index = source.index(after: index) // ">"
            guard let url = MarkdownURL.actionable(body) else {
                index = start
                return nil
            }
            return .link(label: [.text(body)], url: url)
        }

        /// GFM autolink literal: http(s)://… or www.… up to whitespace, with
        /// trailing sentence punctuation excluded.
        mutating func consumeBareURL() -> MDInline? {
            guard let char = peek(0), char == "h" || char == "w" else { return nil }
            let remainder = source[index...]
            let prefix: String
            if remainder.hasPrefix("http://") || remainder.hasPrefix("https://") {
                prefix = ""
            } else if remainder.hasPrefix("www.") {
                prefix = "http://"
            } else {
                return nil
            }
            let end = urlEnd()
            guard end > index else { return nil }
            let text = String(source[index..<end])
            // A bare domain needs a dot in its host part.
            if !prefix.isEmpty {
                let host = text.split(separator: "/").first.map(String.init) ?? text
                guard host.dropFirst(4).contains(".") else { return nil }
            }
            let href = prefix + text
            index = end
            guard let url = MarkdownURL.actionable(href) else {
                return .text(text)
            }
            return .link(label: [.text(text)], url: url)
        }

        /// End of a bare URL: whitespace, `<`, or trailing sentence
        /// punctuation (GFM autolink literal rules).
        func urlEnd() -> String.Index {
            var i = index
            while i < source.endIndex {
                let char = source[i]
                if char.isWhitespace || char == "<" || char == ">" || char == "\"" {
                    break
                }
                i = source.index(after: i)
            }
            let trailing = CharacterSet(charactersIn: ".,!?;:)]}'\"")
            while i > index,
                  let scalar = source[source.index(before: i)].unicodeScalars.first,
                  trailing.contains(scalar) {
                i = source.index(before: i)
            }
            return i
        }

        func previousCharacter() -> Character? {
            guard index > source.startIndex else { return nil }
            return source[source.index(before: index)]
        }

        func plainText(of inline: [MDInline]) -> String {
            inline.map { node in
                switch node {
                case .text(let s): return s
                case .code(let s): return s
                case .strong(let c), .emphasis(let c), .strike(let c),
                     .plainLink(let c):
                    return plainText(of: c)
                case .link(let label, _): return plainText(of: label)
                case .image(let alt, _): return alt
                case .footnoteRef(let id): return "[^\(id)]"
                }
            }.joined()
        }
    }
}

// MARK: - Block scanner

struct MarkdownScanner: Equatable {
    enum Open: Equatable {
        case paragraph([String])
        case code(fence: String, language: String?, lines: [String])
        /// First `|` line seen; becomes a table when the next line is a
        /// delimiter row, otherwise it flushes back to a paragraph.
        case tableCandidate(String)
        case table(header: String, delimiter: String, rows: [String])
        case list([String])
        case quote([String])
        case footnoteDef(id: String, lines: [String])
    }

    private(set) var closed: [MDBlock] = []
    private(set) var footnotes: [MDFootnote] = []
    private var open: Open?

    // MARK: feed

    mutating func feed(_ line: String) {
        switch open {
        case .code(let fence, let language, var lines):
            if isClosingFence(line, fence: fence) {
                closed.append(.code(language: language, text: lines.joined(separator: "\n")))
                open = nil
            } else {
                lines.append(line)
                open = .code(fence: fence, language: language, lines: lines)
            }

        case .paragraph(let lines):
            if let heading = setextHeading(lines, marker: line) {
                closed.append(heading)
                open = nil
            } else if line.trimmingCharacters(in: .whitespaces).isEmpty {
                closed.append(.paragraph(MarkdownInlineParser.parse(lines.joined(separator: "\n"))))
                open = nil
            } else if startsBlock(line) {
                closed.append(.paragraph(MarkdownInlineParser.parse(lines.joined(separator: "\n"))))
                open = nil
                dispatch(line)
            } else {
                open = .paragraph(lines + [line])
            }

        case .tableCandidate(let header):
            if isDelimiterRow(line) {
                open = .table(header: header, delimiter: line, rows: [])
            } else {
                closed.append(.paragraph(MarkdownInlineParser.parse(header)))
                open = nil
                dispatch(line)
            }

        case .table(let header, let delimiter, let rows):
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                closeTable(header: header, delimiter: delimiter, rows: rows)
            } else if trimmed.hasPrefix("|") {
                open = .table(header: header, delimiter: delimiter, rows: rows + [line])
            } else {
                closeTable(header: header, delimiter: delimiter, rows: rows)
                dispatch(line)
            }

        case .list(let lines):
            // Blank lines join the raw list (parseList skips them); any other
            // foreign line flushes the list first.
            if line.trimmingCharacters(in: .whitespaces).isEmpty
                || listContinuation(line, lines: lines) {
                open = .list(lines + [line])
            } else {
                flushList(lines)
                dispatch(line)
            }

        case .quote(let lines):
            if line.hasPrefix(">") {
                var body = String(line.dropFirst())
                if body.hasPrefix(" ") { body.removeFirst() }
                open = .quote(lines + [body])
            } else if line.trimmingCharacters(in: .whitespaces).isEmpty {
                appendQuote(lines)
                open = nil
            } else {
                appendQuote(lines)
                open = nil
                dispatch(line)
            }

        case .footnoteDef(let id, let lines):
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                flushFootnote(id: id, lines: lines)
            } else if line.hasPrefix("  ") || line.hasPrefix("\t") {
                open = .footnoteDef(id: id, lines: lines + [line])
            } else {
                flushFootnote(id: id, lines: lines)
                dispatch(line)
            }

        case nil:
            if line.trimmingCharacters(in: .whitespaces).isEmpty { return }
            dispatch(line)
        }
    }

    /// Materialises the still-open tail block (called on every streaming
    /// update; closed blocks stay untouched).
    mutating func render() -> [MDBlock] {
        if case .footnoteDef(let id, let lines) = open {
            addFootnote(id: id, lines: lines)
        }
        var blocks = closed
        if let tail = materializeOpen() {
            blocks.append(tail)
        }
        if !footnotes.isEmpty {
            blocks.append(.footnotes(footnotes))
        }
        return blocks
    }

    // MARK: dispatch (no open block)

    private mutating func dispatch(_ line: String) {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if let def = footnoteDefinition(trimmed) {
            open = .footnoteDef(id: def.id, lines: [def.body])
            return
        }
        if let fence = fenceMarker(trimmed) {
            open = .code(fence: fence.fence, language: fence.language, lines: [])
            return
        }
        if let heading = atxHeading(trimmed) {
            closed.append(.heading(level: heading.level, inline: heading.inline))
            return
        }
        if isRule(trimmed) {
            closed.append(.hr)
            return
        }
        if Self.markerInfo(for: line) != nil {
            open = .list([line])
            return
        }
        if line.hasPrefix(">") {
            var body = String(line.dropFirst())
            if body.hasPrefix(" ") { body.removeFirst() }
            open = .quote([body])
            return
        }
        if trimmed.hasPrefix("|") {
            open = .tableCandidate(line)
            return
        }
        open = .paragraph([line])
    }

    private mutating func flushList(_ lines: [String]) {
        if let list = Self.parseList(lines) {
            closed.append(.list(list))
        }
        open = nil
    }

    private mutating func closeTable(header: String, delimiter: String, rows: [String]) {
        closed.append(Self.parseTable(header: header, delimiter: delimiter, rows: rows))
        open = nil
    }

    private mutating func flushFootnote(id: String, lines: [String]) {
        addFootnote(id: id, lines: lines)
        open = nil
    }

    private mutating func addFootnote(id: String, lines: [String]) {
        guard !footnotes.contains(where: { $0.id == id }) else { return }
        footnotes.append(MDFootnote(id: id,
                                    content: MarkdownInlineParser.parse(lines.joined(separator: "\n"))))
    }

    private mutating func appendQuote(_ lines: [String]) {
        var inner = MarkdownScanner()
        for line in lines {
            inner.feed(line)
        }
        let blocks = inner.render()
        // Footnote definitions inside a quote move to the document end.
        if let footnoteBlock = blocks.last, case .footnotes(let defs) = footnoteBlock {
            for def in defs where !footnotes.contains(where: { $0.id == def.id }) {
                footnotes.append(def)
            }
            closed.append(.quote(Array(blocks.dropLast())))
        } else {
            closed.append(.quote(blocks))
        }
    }

    private mutating func materializeOpen() -> MDBlock? {
        switch open {
        case .paragraph(let lines):
            return .paragraph(MarkdownInlineParser.parse(lines.joined(separator: "\n")))
        case .code(_, let language, let lines):
            return .code(language: language, text: lines.joined(separator: "\n"))
        case .tableCandidate(let header):
            return .paragraph(MarkdownInlineParser.parse(header))
        case .table(let header, let delimiter, let rows):
            return Self.parseTable(header: header, delimiter: delimiter, rows: rows)
        case .list(let lines):
            return Self.parseList(lines).map { .list($0) }
        case .quote(let lines):
            var inner = MarkdownScanner()
            for line in lines {
                inner.feed(line)
            }
            let blocks = inner.render()
            if let last = blocks.last, case .footnotes(let defs) = last {
                // Footnote definitions inside a quote move to the document end.
                for def in defs where !footnotes.contains(where: { $0.id == def.id }) {
                    footnotes.append(def)
                }
                return .quote(Array(blocks.dropLast()))
            }
            return .quote(blocks)
        case .footnoteDef:
            return nil
        case nil:
            return nil
        }
    }

    // MARK: line classification

    private func startsBlock(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if footnoteDefinition(trimmed) != nil { return true }
        if fenceMarker(trimmed) != nil { return true }
        if atxHeading(trimmed) != nil { return true }
        if isRule(trimmed) { return true }
        if Self.markerInfo(for: line) != nil { return true }
        if line.hasPrefix(">") { return true }
        if trimmed.hasPrefix("|") { return true }
        return false
    }

    private func setextHeading(_ lines: [String], marker: String) -> MDBlock? {
        let trimmed = marker.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return nil }
        guard trimmed.allSatisfy({ $0 == "=" }) || trimmed.allSatisfy({ $0 == "-" }) else {
            return nil
        }
        let level = trimmed.first == "=" ? 1 : 2
        let text = lines.joined(separator: "\n")
        return .heading(level: level, inline: MarkdownInlineParser.parse(text))
    }

    private struct FenceMarker {
        var fence: String
        var language: String?
    }

    private func fenceMarker(_ trimmed: String) -> FenceMarker? {
        guard trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") else { return nil }
        let char = trimmed.first!
        var count = 0
        for c in trimmed where c == char {
            count += 1
        }
        guard count >= 3 else { return nil }
        let info = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
        // A backtick fence's info string may not contain backticks.
        if char == "`", info.contains("`") { return nil }
        let language = info.split(separator: " ").first.map(String.init)
        return FenceMarker(fence: String(repeating: String(char), count: count),
                           language: (language?.isEmpty == false) ? language : nil)
    }

    private func isClosingFence(_ line: String, fence: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix(fence) else { return false }
        let char = fence.first!
        var count = 0
        for c in trimmed where c == char {
            count += 1
        }
        guard count >= fence.count else { return false }
        return String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces).isEmpty
    }

    private func atxHeading(_ trimmed: String) -> (level: Int, inline: [MDInline])? {
        guard trimmed.hasPrefix("#") else { return nil }
        var level = 0
        var i = trimmed.startIndex
        while i < trimmed.endIndex, trimmed[i] == "#" {
            level += 1
            i = trimmed.index(after: i)
        }
        guard level <= 6 else { return nil }
        guard i < trimmed.endIndex, trimmed[i] == " " || trimmed[i] == "\t" else { return nil }
        var text = String(trimmed[i...]).trimmingCharacters(in: .whitespaces)
        while text.hasSuffix("#") { text.removeLast() }
        text = text.trimmingCharacters(in: .whitespaces)
        return (level, MarkdownInlineParser.parse(text))
    }

    private func isRule(_ trimmed: String) -> Bool {
        guard trimmed.count >= 3 else { return false }
        let char = trimmed.first!
        guard char == "-" || char == "*" || char == "_" else { return false }
        return trimmed.allSatisfy { $0 == char }
    }

    private func isDelimiterRow(_ line: String) -> Bool {
        let cells = Self.splitTableRow(line.trimmingCharacters(in: .whitespaces))
        guard !cells.isEmpty else { return false }
        return cells.allSatisfy { cell in
            let c = cell.trimmingCharacters(in: .whitespaces)
            var core = Substring(c)
            if core.hasPrefix(":") { core = core.dropFirst() }
            if core.hasSuffix(":") { core = core.dropLast() }
            return !core.isEmpty && core.allSatisfy { $0 == "-" }
        }
    }

    private func footnoteDefinition(_ trimmed: String) -> (id: String, body: String)? {
        guard trimmed.hasPrefix("[^") else { return nil }
        guard let close = trimmed.firstIndex(of: "]") else { return nil }
        // Skip "[^": the identifier starts after the caret.
        let idStart = trimmed.index(after: trimmed.index(after: trimmed.startIndex))
        guard idStart < close else { return nil }
        let id = String(trimmed[idStart..<close])
        let after = trimmed.index(after: close)
        guard after < trimmed.endIndex, trimmed[after] == ":" else { return nil }
        let body = String(trimmed[trimmed.index(after: after)...])
            .trimmingCharacters(in: .whitespaces)
        return (id, body)
    }

    private func listContinuation(_ line: String, lines: [String]) -> Bool {
        guard let first = lines.first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }),
              let base = Self.markerInfo(for: first) else { return false }
        if let marker = Self.markerInfo(for: line) {
            // Marker type changes start a new list (a bullet list followed by
            // an ordered one is two lists in CommonMark); a marker at or
            // beyond the base indent continues this one.
            return marker.ordered == base.ordered && marker.indent >= base.indent
        }
        // Indented continuation line of the current item.
        let indent = line.prefix(while: { $0 == " " }).count
        return indent > base.indent
    }

    // MARK: lists

    private static func parseList(_ lines: [String]) -> MDList? {
        let nonEmpty = lines.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        guard let first = nonEmpty.first, let firstMarker = markerInfo(for: first) else {
            return nil
        }
        let baseIndent = firstMarker.indent
        var items: [MDListItem] = []
        var index = 0
        while index < lines.count {
            let line = lines[index]
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                index += 1
                continue
            }
            guard let marker = markerInfo(for: line), marker.indent <= baseIndent + 1 else {
                index += 1
                continue
            }
            var item = MDListItem(task: marker.task,
                                  content: MarkdownInlineParser.parse(marker.content),
                                  sublist: nil)
            index += 1
            // Deeper lines: leading plain continuations join the item,
            // marker lines start a nested list.
            var continuation: [String] = []
            var sublistLines: [String] = []
            while index < lines.count {
                let deeper = lines[index]
                if deeper.trimmingCharacters(in: .whitespaces).isEmpty {
                    if sublistLines.isEmpty {
                        continuation.append(deeper)
                    } else {
                        sublistLines.append(deeper)
                    }
                    index += 1
                    continue
                }
                let indent = deeper.prefix(while: { $0 == " " }).count
                if indent <= baseIndent + 1 { break }
                if markerInfo(for: deeper) != nil {
                    sublistLines.append(deeper)
                } else if sublistLines.isEmpty {
                    continuation.append(deeper)
                } else {
                    sublistLines.append(deeper)
                }
                index += 1
            }
            let joined = continuation
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
            if !joined.isEmpty {
                item.content.append(.text("\n" + joined.joined(separator: "\n")))
            }
            if !sublistLines.isEmpty, let sub = parseList(sublistLines) {
                item.sublist = sub
            }
            items.append(item)
        }
        guard !items.isEmpty else { return nil }
        return MDList(ordered: firstMarker.ordered, items: items)
    }

    private struct MarkerInfo {
        var indent: Int
        var content: String
        var ordered: Bool
        var task: MDTaskState?
    }

    private static func markerInfo(for line: String) -> MarkerInfo? {
        var indent = 0
        var i = line.startIndex
        while i < line.endIndex, line[i] == " " {
            indent += 1
            i = line.index(after: i)
        }
        guard i < line.endIndex else { return nil }
        let unordered = line[i] == "-" || line[i] == "*" || line[i] == "+"
        var ordered = false
        if unordered {
            i = line.index(after: i)
        } else {
            var digits = ""
            while i < line.endIndex, line[i].isNumber {
                digits.append(line[i])
                i = line.index(after: i)
            }
            guard !digits.isEmpty, i < line.endIndex, line[i] == "." || line[i] == ")" else {
                return nil
            }
            ordered = true
            i = line.index(after: i)
        }
        guard i < line.endIndex, line[i] == " " || line[i] == "\t" else { return nil }
        while i < line.endIndex, line[i] == " " || line[i] == "\t" {
            i = line.index(after: i)
        }
        var task: MDTaskState?
        if !ordered, i < line.endIndex, line[i] == "[",
           let close = line[i...].firstIndex(of: "]") {
            let inner = line[line.index(after: i)..<close]
            if inner == " " {
                task = .todo
            } else if inner == "x" || inner == "X" {
                task = .done
            }
            if task != nil {
                i = line.index(after: close)
                if i < line.endIndex, line[i] == " " {
                    i = line.index(after: i)
                }
            }
        }
        return MarkerInfo(indent: indent,
                          content: String(line[i...]),
                          ordered: ordered,
                          task: task)
    }

    // MARK: tables

    static func splitTableRow(_ line: String) -> [String] {
        var body = line.trimmingCharacters(in: .whitespaces)
        if body.hasPrefix("|") { body.removeFirst() }
        if body.hasSuffix("|"), !body.hasSuffix("\\|") { body.removeLast() }
        var cells: [String] = []
        var current = ""
        var escaped = false
        for char in body {
            if escaped {
                current.append(char)
                escaped = false
                continue
            }
            if char == "\\" {
                escaped = true
                current.append(char)
                continue
            }
            if char == "|" {
                cells.append(current)
                current = ""
                continue
            }
            current.append(char)
        }
        cells.append(current)
        return cells
    }

    private static func parseTable(header: String, delimiter: String,
                                   rows: [String]) -> MDBlock {
        let alignCells = splitTableRow(delimiter)
        let aligns: [MDAlign] = alignCells.map { cell in
            let c = cell.trimmingCharacters(in: .whitespaces)
            let leading = c.hasPrefix(":")
            let trailing = c.hasSuffix(":")
            switch (leading, trailing) {
            case (true, true): return .center
            case (true, false): return .left
            case (false, true): return .right
            default: return .none
            }
        }
        let width = max(aligns.count, 1)
        func cells(_ line: String) -> [[MDInline]] {
            var parsed = splitTableRow(line).map {
                MarkdownInlineParser.parse($0.trimmingCharacters(in: .whitespaces))
            }
            while parsed.count < width { parsed.append([]) }
            if parsed.count > width { parsed = Array(parsed.prefix(width)) }
            return parsed
        }
        let resolvedAligns = aligns.isEmpty
            ? Array(repeating: MDAlign.none, count: width)
            : aligns
        return .table(MDTable(header: cells(header),
                              aligns: resolvedAligns,
                              rows: rows.map(cells)))
    }
}
