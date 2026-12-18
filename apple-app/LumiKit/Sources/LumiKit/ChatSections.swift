import Foundation

/// A section of the chat list: the conversations of one period.
public struct ChatSection: Equatable, Identifiable, Sendable {
    public enum Period: Hashable, Sendable {
        case today, yesterday, previous7Days, previous30Days
        /// The first moment of the month, in the calendar used for grouping.
        case month(Date)
    }

    public let period: Period
    public let conversations: [ConversationSummary]
    public var id: Period { period }
}

extension ChatSection {
    /// Whole calendar days from `date` to `now`; zero or less (a clock that is off) counts as today.
    static func daysAgo(_ date: Date, now: Date, calendar: Calendar) -> Int {
        let days = calendar.dateComponents(
            [.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now))
        return max(days.day ?? 0, 0)
    }

    /// Sections of conversations that are already newest first. Days are calendar days of `calendar`'s time zone.
    public static func sections(
        _ conversations: [ConversationSummary], now: Date, calendar: Calendar
    ) -> [ChatSection] {
        var result: [ChatSection] = []
        for conversation in conversations {
            let days = daysAgo(conversation.updatedAt, now: now, calendar: calendar)
            let period: Period =
                switch days {
                case 0: .today
                case 1: .yesterday
                case 2...7: .previous7Days
                case 8...30: .previous30Days
                default: .month(calendar.dateInterval(of: .month, for: conversation.updatedAt)!.start)
                }
            if let last = result.last, last.period == period {
                result[result.count - 1] = ChatSection(
                    period: period, conversations: last.conversations + [conversation])
            } else {
                result.append(ChatSection(period: period, conversations: [conversation]))
            }
        }
        return result
    }

    /// The row's time: a clock time for today and yesterday, the weekday up to six days back, a date before that.
    public static func rowTime(_ date: Date, now: Date, calendar: Calendar, locale: Locale) -> String {
        let days = daysAgo(date, now: now, calendar: calendar)
        var format: Date.FormatStyle =
            switch days {
            case 0...1: Date.FormatStyle(date: .omitted, time: .shortened)
            case 2...6: Date.FormatStyle().weekday(.wide)
            default: Date.FormatStyle().day().month(.defaultDigits).year(.twoDigits)
            }
        format.locale = locale
        format.calendar = calendar
        format.timeZone = calendar.timeZone
        return date.formatted(format)
    }
}
