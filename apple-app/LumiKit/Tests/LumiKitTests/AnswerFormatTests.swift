import Foundation
import Testing

@testable import LumiKit

/// Lumi's answers: lines with inline Markdown, lists and headings, parsed once per finished line.
struct AnswerFormatTests {
    func kinds(_ text: String) -> [String] {
        var format = AnswerFormat()
        format.update(text)
        return format.lines.map { "\($0.kind) \(String($0.text.characters))" }
    }

    @Test func splitsListsHeadingsAndParagraphs() {
        let text =
            "## Apple cake\nYou **need**:\n- 3 apples\n* flour\n\n1. Beat the eggs.\n12. Bake it.\n-not a list\n#no heading"
        #expect(
            kinds(text) == [
                "heading Apple cake", "text You need:", "bullet 3 apples", "bullet flour", "blank ",
                "number(\"1.\") Beat the eggs.", "number(\"12.\") Bake it.", "text -not a list", "text #no heading",
            ])
    }

    @Test func readsWindowsLineEnds() {
        #expect(kinds("# Plan\r\n- eggs\r\nflour") == ["heading Plan", "bullet eggs", "text flour"])
    }

    // Code is shown as written: never a heading or a list row, and without its fences.
    @Test func showsCodeBetweenFencesAsWritten() {
        #expect(
            kinds("Run this:\n```\n# not a heading\n- not a list\n```\n- a list") == [
                "text Run this:", "code # not a heading", "code - not a list", "bullet a list",
            ])
    }

    // Streamed in pieces of any size, including a line end cut in two, the lines are the same as for the whole text.
    @Test func piecesGiveTheSameLinesAsTheWholeText() {
        let text = "# Titel\r\nHallo *Welt*\n\n- eins\r\n```\n# kommentar\n```\nÄpfel 🍎👨‍👩‍👧 Öl\r\n1. Ende"
        let whole = AnswerFormat(text).lines
        let scalars = Array(text.unicodeScalars)
        for size in 1...7 {
            var format = AnswerFormat()
            var sent = String.UnicodeScalarView()
            for start in stride(from: 0, to: scalars.count, by: size) {
                sent.append(contentsOf: scalars[start..<min(start + size, scalars.count)])
                format.update(String(sent))
            }
            #expect(format.lines == whole, "pieces of \(size)")
        }
    }

    @Test func keepsInlineMarkdownInsideALine() throws {
        var format = AnswerFormat()
        format.update("- see [the recipe](https://example.org) with *care*")
        let line = try #require(format.lines.first)
        #expect(line.kind == .bullet)
        #expect(String(line.text.characters) == "see the recipe with care")
        #expect(line.text.runs.compactMap(\.link) == [URL(string: "https://example.org")!])
    }

    // A token re-parses only the unfinished last line, so the cost per token does not grow with the reply.
    @Test func parsesAFinishedLineOnce() {
        var format = AnswerFormat()
        var text = ""
        for token in ["First ", "line.\n", "Second ", "line.\n", "Third", " line"] {
            text += token
            format.update(text)
        }
        #expect(format.lines.map { String($0.text.characters) } == ["First line.", "Second line.", "Third line"])
        // The two finished lines once each, plus the unfinished line on the four tokens that leave one.
        #expect(format.parses == 6)
    }

    @Test func startsOverWhenTheTextIsReplaced() {
        var format = AnswerFormat()
        format.update("Old line.\nMore")
        format.update("New")
        #expect(format.lines.map { String($0.text.characters) } == ["New"])
    }

    // A question keeps its place in the answer: the text before it, the card, then the text after it.
    @Test func splitsAnAnswerAtItsQuestions() {
        let text = "Ich lösche das. Okay, dann lasse ich das."
        let offset = "Ich lösche das. ".utf8.count
        #expect(answerPieces(text, at: [offset]) == ["Ich lösche das. ", "Okay, dann lasse ich das."])
        #expect(answerPieces(text, at: []) == [text])
        #expect(answerPieces("Kurz", at: [100]) == ["Kurz", ""])
    }
}
