import Foundation
import Testing

@testable import LumiKit

struct ChatSectionsTests {
    static let zone = TimeZone(identifier: "Pacific/Auckland")!
    var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = Self.zone
        return calendar
    }

    /// Friday 18 December 2026, 10:00 in Zurich.
    var now: Date { at(2026, 12, 18, 10, 0) }

    func at(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 12, _ minute: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute))!
    }

    func chat(_ id: Int, _ date: Date) -> ConversationSummary {
        ConversationSummary(id: id, title: "Chat \(id)", updatedAt: date)
    }

    func periods(_ dates: [Date]) -> [ChatSection.Period] {
        let chats = dates.enumerated().map { chat($0.offset, $0.element) }
        return ChatSection.sections(chats, now: now, calendar: calendar).map(\.period)
    }

    @Test func emptyListHasNoSections() {
        #expect(ChatSection.sections([], now: now, calendar: calendar).isEmpty)
    }

    @Test func todayAndYesterdayAreCalendarDays() {
        // 23 hours ago is still yesterday; 00:01 today is today even though it is nearer than 24 hours.
        #expect(
            periods([at(2026, 12, 18, 0, 1), at(2026, 12, 17, 23, 59), at(2026, 12, 17, 0, 0)]) == [.today, .yesterday])
        #expect(periods([at(2026, 12, 16, 23, 59)]) == [.previous7Days])
    }

    @Test func sevenAndThirtyDayEdges() {
        #expect(periods([at(2026, 12, 11, 23, 59)]) == [.previous7Days])  // 7 days back
        #expect(periods([at(2026, 12, 10, 12)]) == [.previous30Days])  // 8 days back
        #expect(periods([at(2026, 11, 18, 0, 0)]) == [.previous30Days])  // 30 days back
        #expect(periods([at(2026, 11, 17, 23, 59)]) == [.month(at(2026, 11, 1, 0, 0))])  // 31 days back
    }

    @Test func monthsAndYears() {
        let periods = periods([
            at(2026, 11, 10), at(2026, 11, 2), at(2026, 10, 31), at(2026, 1, 5), at(2025, 12, 31), at(2025, 12, 1),
        ])
        #expect(
            periods == [
                .month(at(2026, 11, 1, 0, 0)), .month(at(2026, 10, 1, 0, 0)), .month(at(2026, 1, 1, 0, 0)),
                .month(at(2025, 12, 1, 0, 0)),
            ])
    }

    @Test func twoChatsInOneMonthShareASection() {
        let sections = ChatSection.sections(
            [chat(1, at(2026, 11, 10)), chat(2, at(2026, 11, 2))], now: now, calendar: calendar)
        #expect(sections.count == 1)
        #expect(sections[0].conversations.map(\.id) == [1, 2])
    }

    @Test func aFutureDateIsToday() {
        #expect(periods([at(2026, 12, 20), at(2027, 3, 1)]) == [.today])
    }

    @Test func rowTimeForEachCase() {
        let us = Locale(identifier: "en_US")
        let ch = Locale(identifier: "de_CH")
        func time(_ date: Date, _ locale: Locale) -> String {
            ChatSection.rowTime(date, now: now, calendar: calendar, locale: locale)
        }
        #expect(time(at(2026, 12, 18, 15, 5), us).contains("3:05"))
        #expect(time(at(2026, 12, 17, 15, 5), ch) == "15:05")
        #expect(time(at(2026, 12, 15), us) == "Tuesday")
        #expect(time(at(2026, 12, 15), ch) == "Dienstag")
        #expect(time(at(2026, 12, 11), us) == "12/11/26")
        #expect(time(at(2026, 12, 11), ch) == "11.12.26")
        // The edges: 2 and 6 days back are weekdays, 7 days back is a date.
        #expect(time(at(2026, 12, 16, 0, 0), us) == "Wednesday")
        #expect(time(at(2026, 12, 12, 23, 59), us) == "Saturday")
        #expect(time(at(2026, 12, 11, 23, 59), us) == "12/11/26")
        // The calendar reaches the formatter: 2026 is 2569 in the Buddhist calendar.
        var buddhist = Calendar(identifier: .buddhist)
        buddhist.timeZone = Self.zone
        #expect(ChatSection.rowTime(at(2026, 12, 11), now: now, calendar: buddhist, locale: us) == "12/11/69 BE")
        // A future date shows a clock time.
        #expect(time(at(2026, 12, 20, 15, 5), ch) == "15:05")
    }
}
