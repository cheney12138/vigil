import Foundation
import XCTest

@testable import AgentPulseNotch

final class AutoRetryAuditTests: XCTestCase {
    private func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suiteName = "com.agentpulse.tests.autoretry-audit.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return (defaults, suiteName)
    }

    private func makeCalendarAndDate(year: Int, month: Int, day: Int, hour: Int, minute: Int) -> (Calendar, Date) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let date = calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute))!
        return (calendar, date)
    }

    @MainActor
    func testTriggeredRecoveredExhaustedAndPersistenceAcrossRecreation() {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let now = Date()
        let store1 = PulseStore(userDefaults: defaults)
        XCTAssertEqual(store1.autoRetryAudit.totalTriggeredCount, 0)
        XCTAssertEqual(store1.autoRetryAudit.recoveredRoundCount, 0)
        XCTAssertEqual(store1.autoRetryAudit.exhaustedRoundCount, 0)

        store1.recordAutoRetryTriggered(
            sessionId: "sess-a",
            projectName: "Vigil",
            attempt: 1,
            maxAttempts: 3,
            path: .foreground,
            now: now
        )
        store1.recordAutoRetryRecovered(
            sessionId: "sess-a",
            projectName: "Vigil",
            attempts: 1,
            now: now.addingTimeInterval(25)
        )

        store1.recordAutoRetryTriggered(
            sessionId: "sess-b",
            projectName: "Backend",
            attempt: 1,
            maxAttempts: 3,
            path: .background,
            now: now.addingTimeInterval(40)
        )
        store1.recordAutoRetryTriggered(
            sessionId: "sess-b",
            projectName: "Backend",
            attempt: 2,
            maxAttempts: 3,
            path: .background,
            now: now.addingTimeInterval(48)
        )
        store1.recordAutoRetryExhausted(
            sessionId: "sess-b",
            projectName: "Backend",
            attempts: 3,
            maxAttempts: 3,
            path: .background,
            now: now.addingTimeInterval(60)
        )

        let store2 = PulseStore(userDefaults: defaults)
        XCTAssertEqual(store2.autoRetryAudit.totalTriggeredCount, 3)
        XCTAssertEqual(store2.autoRetryAudit.todayTriggeredCount(now: now), 3)
        XCTAssertEqual(store2.autoRetryAudit.recoveredRoundCount, 1)
        XCTAssertEqual(store2.autoRetryAudit.exhaustedRoundCount, 1)
        XCTAssertEqual(store2.autoRetryAudit.recentEntries.count, 3)
        XCTAssertEqual(store2.autoRetryAudit.recentEntries[0].sessionId, "sess-b")
        XCTAssertEqual(store2.autoRetryAudit.recentEntries[0].outcome, .exhausted)
        XCTAssertEqual(store2.autoRetryAudit.recentEntries[0].path, .background)
        XCTAssertEqual(store2.autoRetryAudit.recentEntries[2].sessionId, "sess-a")
        XCTAssertEqual(store2.autoRetryAudit.recentEntries[2].outcome, .recovered)
        XCTAssertEqual(store2.autoRetryAudit.recentEntries[2].path, .foreground)
    }

    func testDayRolloverAndRingBufferCapAtFifty() {
        let (calendar, day1) = makeCalendarAndDate(year: 2026, month: 12, day: 22, hour: 10, minute: 0)
        let day2 = calendar.date(byAdding: .day, value: 1, to: day1)!

        var snapshot = AutoRetryAuditSnapshot()
        for i in 1...60 {
            snapshot.recordTriggered(
                sessionId: "sess-\(i)",
                projectName: "Proj",
                attempt: 1,
                maxAttempts: 3,
                path: i % 2 == 0 ? .background : .foreground,
                now: day1.addingTimeInterval(Double(i)),
                calendar: calendar
            )
        }

        XCTAssertEqual(snapshot.totalTriggeredCount, 60)
        XCTAssertEqual(snapshot.todayTriggeredCount(now: day1, calendar: calendar), 60)
        XCTAssertEqual(snapshot.todayTriggeredCount(now: day2, calendar: calendar), 0)
        XCTAssertEqual(snapshot.recentEntries.count, AutoRetryAuditSnapshot.maxRecentEntries)
        XCTAssertEqual(snapshot.recentEntries.first?.sessionId, "sess-60")

        snapshot.recordTriggered(
            sessionId: "sess-next-day",
            projectName: "Proj",
            attempt: 1,
            maxAttempts: 3,
            path: .foreground,
            now: day2,
            calendar: calendar
        )
        XCTAssertEqual(snapshot.totalTriggeredCount, 61)
        XCTAssertEqual(snapshot.todayTriggeredCount(now: day2, calendar: calendar), 1)
        XCTAssertEqual(snapshot.recentEntries.count, AutoRetryAuditSnapshot.maxRecentEntries)
    }

    @MainActor
    func testResetPreferencesPreservesAuditAndClearWipesAudit() {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(userDefaults: defaults)
        store.setAutoRetryEnabled(false, showFeedbackToast: false)
        store.recordAutoRetryTriggered(
            sessionId: "sess-keep",
            projectName: "Vigil",
            attempt: 1,
            maxAttempts: 3,
            path: .foreground
        )

        store.resetPreferencesToDefaults()
        XCTAssertTrue(store.autoRetryEnabled)
        XCTAssertEqual(store.autoRetryAudit.totalTriggeredCount, 1)
        XCTAssertEqual(store.autoRetryAudit.recentEntries.count, 1)

        store.clearAutoRetryAudit()
        XCTAssertEqual(store.autoRetryAudit.totalTriggeredCount, 0)
        XCTAssertEqual(store.autoRetryAudit.recoveredRoundCount, 0)
        XCTAssertEqual(store.autoRetryAudit.exhaustedRoundCount, 0)
        XCTAssertTrue(store.autoRetryAudit.recentEntries.isEmpty)
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.autoRetryAuditBootstrappedFromTrace))

        let reloaded = PulseStore(userDefaults: defaults)
        XCTAssertEqual(reloaded.autoRetryAudit.totalTriggeredCount, 0)
    }

    func testParseFromTraceJSONLinesUsesRealFlatSchema() {
        let (calendar, now) = makeCalendarAndDate(year: 2026, month: 12, day: 23, hour: 12, minute: 0)
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let yesterdayMs = nowMs - 86_400_000

        let lines = [
            #"{"sessionId":"old-sess","attempt":"1","ts":\#(yesterdayMs),"event":"auto_retry_triggered","path":"foreground"}"#,
            #"{"event":"unrelated_event","ts":\#(yesterdayMs + 1000)}"#,
            #"{"sessionId":"old-sess","attempts":"1","ts":\#(yesterdayMs + 25000),"event":"auto_retry_recovered","projectName":"OldRepo"}"#,
            #"{"sessionId":"cur-sess","attempt":"1","ts":\#(nowMs - 10000),"event":"auto_retry_triggered","path":"foreground"}"#,
            #"{"sessionId":"cur-sess","attempt":"2","ts":\#(nowMs - 5000),"event":"auto_retry_triggered","path":"background","projectName":"AgentBuild"}"#,
            #"{"sessionId":"cur-sess","attempts":"3","ts":\#(nowMs - 1000),"event":"auto_retry_exhausted","path":"background","projectName":"AgentBuild"}"#,
            "{not-valid-json",
        ].joined(separator: "\n")

        let parsed = AutoRetryAuditSnapshot.parseFromTraceJSONLines(
            lines,
            defaultMaxAttempts: 3,
            calendar: calendar,
            now: now
        )

        XCTAssertEqual(parsed.totalTriggeredCount, 3)
        XCTAssertEqual(parsed.todayTriggeredCount(now: now, calendar: calendar), 2)
        XCTAssertEqual(parsed.recoveredRoundCount, 1)
        XCTAssertEqual(parsed.exhaustedRoundCount, 1)
        XCTAssertEqual(parsed.recentEntries.count, 3)
        XCTAssertEqual(parsed.recentEntries[0].sessionId, "cur-sess")
        XCTAssertEqual(parsed.recentEntries[0].projectName, "AgentBuild")
        XCTAssertEqual(parsed.recentEntries[0].path, .background)
        XCTAssertEqual(parsed.recentEntries[0].outcome, .exhausted)
        XCTAssertEqual(parsed.recentEntries[2].sessionId, "old-sess")
        XCTAssertEqual(parsed.recentEntries[2].projectName, "Antigravity")
        XCTAssertEqual(parsed.recentEntries[2].outcome, .recovered)
    }
}
