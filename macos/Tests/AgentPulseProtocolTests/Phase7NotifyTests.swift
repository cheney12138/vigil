import AppKit
import Foundation
import SwiftUI
@preconcurrency import UserNotifications
import XCTest

@testable import AgentPulseNotch

final class Phase7NotifyTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Phase7NotifyTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func encodeToJsonObject(_ value: some Encodable) throws -> [String: Any] {
        let data = try JSONEncoder().encode(value)
        let raw = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(raw as? [String: Any])
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let raw = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(raw as? [String: Any])
    }

    private final class SentRawJsonRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []

        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }

        func snapshot() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            return lines
        }
    }

    @MainActor
    private final class MockNotificationDeliveryClient: LocalNotificationDelivering {
        private(set) weak var delegate: UNUserNotificationCenterDelegate?
        private(set) var requestAuthorizationCalls: [UNAuthorizationOptions] = []
        private(set) var deliveredRequests: [UNNotificationRequest] = []

        func setDelegate(_ delegate: UNUserNotificationCenterDelegate?) {
            self.delegate = delegate
        }

        func requestAuthorization(options: UNAuthorizationOptions) {
            requestAuthorizationCalls.append(options)
        }

        func add(_ request: UNNotificationRequest) {
            deliveredRequests.append(request)
        }
    }

    // MARK: - 1. ClientFocusState Encoding / Decoding

    func testClientFocusStateLegacyAndPresenceRoundtrip() throws {
        // 旧版不含 presence 扩展字段的 JSON 解码应保持全 nil，100% 向后兼容
        let legacyJson = """
        {
          "frontmostBundleId": "com.apple.Terminal",
          "frontmostAppName": "Terminal",
          "frontmostPid": 4242,
          "mountedAntigravitySessionIds": ["s-1"],
          "deferralMode": "all",
          "updatedAt": 1760000000000
        }
        """
        let legacyDecoded = try JSONDecoder().decode(ClientFocusState.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacyDecoded.frontmostBundleId, "com.apple.Terminal")
        XCTAssertNil(legacyDecoded.isScreenLocked)
        XCTAssertNil(legacyDecoded.isDisplaysAsleep)
        XCTAssertNil(legacyDecoded.isScreensaverRunning)
        XCTAssertNil(legacyDecoded.idleSeconds)
        XCTAssertNil(legacyDecoded.presenceState)

        // 编码时 nil 字段不应输出
        let legacyEncoded = try encodeToJsonObject(legacyDecoded)
        XCTAssertNil(legacyEncoded["isScreenLocked"])
        XCTAssertNil(legacyEncoded["isDisplaysAsleep"])
        XCTAssertNil(legacyEncoded["isScreensaverRunning"])
        XCTAssertNil(legacyEncoded["idleSeconds"])
        XCTAssertNil(legacyEncoded["presenceState"])

        // 含完整 presence 字段的编解码
        let fullState = ClientFocusState(
            frontmostBundleId: "com.google.antigravity",
            frontmostAppName: "Antigravity",
            frontmostPid: 8888,
            mountedAntigravitySessionIds: ["conv-a"],
            deferralMode: "gui_only",
            updatedAt: 1_760_000_123_000,
            isScreenLocked: true,
            isDisplaysAsleep: false,
            isScreensaverRunning: true,
            idleSeconds: 412.5,
            presenceState: "away"
        )
        let encoded = try encodeToJsonObject(fullState)
        XCTAssertEqual(encoded["isScreenLocked"] as? Bool, true)
        XCTAssertEqual(encoded["isDisplaysAsleep"] as? Bool, false)
        XCTAssertEqual(encoded["isScreensaverRunning"] as? Bool, true)
        XCTAssertEqual(encoded["idleSeconds"] as? Double, 412.5)
        XCTAssertEqual(encoded["presenceState"] as? String, "away")

        let data = try JSONEncoder().encode(fullState)
        let roundtripped = try JSONDecoder().decode(ClientFocusState.self, from: data)
        XCTAssertEqual(roundtripped, fullState)
    }

    // MARK: - 2. SceneMuteMonitor.computePresenceState

    func testComputePresenceStateCoversAllSignalsAndThresholds() {
        // 锁屏 / 息屏 / 屏保 无论空闲秒数多少一律判定为 away
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: true,
                displaysAsleep: false,
                screensaverRunning: false,
                idleSeconds: 0,
                awayThresholdSec: 300
            ),
            "away"
        )
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: true,
                screensaverRunning: false,
                idleSeconds: 2,
                awayThresholdSec: 300
            ),
            "away"
        )
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: false,
                screensaverRunning: true,
                idleSeconds: 5,
                awayThresholdSec: 300
            ),
            "away"
        )

        // 默认 300s 阈值：>=300 away，>=100 idle，<100 active
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: false,
                screensaverRunning: false,
                idleSeconds: 300,
                awayThresholdSec: 300
            ),
            "away"
        )
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: false,
                screensaverRunning: false,
                idleSeconds: 100,
                awayThresholdSec: 300
            ),
            "idle"
        )
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: false,
                screensaverRunning: false,
                idleSeconds: 99.9,
                awayThresholdSec: 300
            ),
            "active"
        )

        // 极小阈值钳制：away >= max(30, awayThresholdSec), idle >= max(15, floor(away/3))
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: false,
                screensaverRunning: false,
                idleSeconds: 20,
                awayThresholdSec: 10
            ),
            "idle"
        )
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: false,
                screensaverRunning: false,
                idleSeconds: 14,
                awayThresholdSec: 10
            ),
            "active"
        )
        XCTAssertEqual(
            SceneMuteMonitor.computePresenceState(
                screenLocked: false,
                displaysAsleep: false,
                screensaverRunning: false,
                idleSeconds: 30,
                awayThresholdSec: 10
            ),
            "away"
        )
    }

    // MARK: - 3. RemoteNotifyConfig & IPC Client/Server Messages

    func testRemoteNotifyConfigAndIpcMessagesEncodeDecode() throws {
        let config = RemoteNotifyConfig(
            enabled: true,
            macosLocalNotificationsEnabled: true,
            awayIdleThresholdSec: 600,
            approvalGraceAwaySec: 15,
            approvalGraceActiveSec: 90,
            minWaveDurationSec: 120,
            cooldownSec: 180,
            events: RemoteNotifyEvents(
                approvalPending: true,
                stalledOrRedAlert: false,
                longWaveSettled: true
            ),
            quietHours: RemoteNotifyQuietHours(enabled: true, startHour: 23, endHour: 7),
            dingtalkStream: DingtalkStreamConfig(
                enabled: true,
                clientId: "ding-app-1",
                clientSecret: "${DINGTALK_STREAM_SECRET}",
                cardTemplateId: "tpl-001.schema",
                targetUserIds: ["staff-001"]
            )
        )

        // 验证 events CodingKeys 蛇形映射，且编码结果不再包含废弃的 channels 字段
        let configObj = try encodeToJsonObject(config)
        XCTAssertNil(configObj["channels"])
        let eventsObj = try XCTUnwrap(configObj["events"] as? [String: Any])
        XCTAssertEqual(eventsObj["approval_pending"] as? Bool, true)
        XCTAssertEqual(eventsObj["stalled_or_red_alert"] as? Bool, false)
        XCTAssertEqual(eventsObj["long_wave_settled"] as? Bool, true)

        // IpcClientMessage 编码
        let getObj = try encodeToJsonObject(IpcClientMessage.notifyConfigGet(requestId: "req-get-1"))
        XCTAssertEqual(getObj["type"] as? String, "notify_config_get")
        XCTAssertEqual(getObj["requestId"] as? String, "req-get-1")

        let updateObj = try encodeToJsonObject(
            IpcClientMessage.notifyConfigUpdate(requestId: "req-upd-1", config: config)
        )
        XCTAssertEqual(updateObj["type"] as? String, "notify_config_update")
        XCTAssertEqual(updateObj["requestId"] as? String, "req-upd-1")
        XCTAssertNotNil(updateObj["config"])

        let testAllObj = try encodeToJsonObject(IpcClientMessage.notifyTest(requestId: "req-test-1", channelId: nil))
        XCTAssertEqual(testAllObj["type"] as? String, "notify_test")
        XCTAssertEqual(testAllObj["requestId"] as? String, "req-test-1")
        XCTAssertNil(testAllObj["channelId"])

        let testSingleObj = try encodeToJsonObject(
            IpcClientMessage.notifyTest(requestId: "req-test-2", channelId: "dingtalk_stream")
        )
        XCTAssertEqual(testSingleObj["channelId"] as? String, "dingtalk_stream")

        // IpcServerMessage.notifyConfigSnapshot 解码
        let snapshotJson = """
        {
          "type": "notify_config_snapshot",
          "requestId": "req-upd-1",
          "presenceState": "away",
          "config": {
            "enabled": true,
            "macosLocalNotificationsEnabled": false,
            "awayIdleThresholdSec": 900,
            "approvalGraceAwaySec": 30,
            "approvalGraceActiveSec": 120,
            "minWaveDurationSec": 300,
            "cooldownSec": 60,
            "events": {
              "approval_pending": true,
              "stalled_or_red_alert": true,
              "long_wave_settled": false
            },
            "quietHours": {
              "enabled": true,
              "startHour": 22,
              "endHour": 8
            },
            "dingtalkStream": {
              "enabled": true,
              "clientId": "ding-snap-1",
              "targetUserIds": ["staff-snap"]
            }
          }
        }
        """
        let decodedSnap = try JSONDecoder().decode(IpcServerMessage.self, from: Data(snapshotJson.utf8))
        guard case let .notifyConfigSnapshot(snapReqId, snapConfig, snapPresence, snapErr) = decodedSnap else {
            return XCTFail("Expected .notifyConfigSnapshot")
        }
        XCTAssertEqual(snapReqId, "req-upd-1")
        XCTAssertEqual(snapPresence, "away")
        XCTAssertNil(snapErr)
        XCTAssertTrue(snapConfig.enabled)
        XCTAssertFalse(snapConfig.macosLocalNotificationsEnabled)
        XCTAssertEqual(snapConfig.awayIdleThresholdSec, 900)
        XCTAssertFalse(snapConfig.events.longWaveSettled)
        XCTAssertEqual(snapConfig.dingtalkStream?.clientId, "ding-snap-1")

        // IpcServerMessage.notifyTestResult 解码（含省略 kind 时的 dingtalk_stream 兜底默认值）
        let testResultJson = """
        {
          "type": "notify_test_result",
          "requestId": "req-test-2",
          "ok": true,
          "summary": "已向 2/2 个渠道发送测试消息",
          "results": [
            {
              "channelId": "dingtalk_stream",
              "channelName": "钉钉 Stream 互动卡片",
              "kind": "dingtalk_stream",
              "ok": true,
              "statusCode": 200,
              "latencyMs": 142
            },
            {
              "channelId": "fallback-default",
              "channelName": "默认兜底通道",
              "ok": true,
              "latencyMs": 12
            }
          ]
        }
        """
        let decodedTestResult = try JSONDecoder().decode(IpcServerMessage.self, from: Data(testResultJson.utf8))
        guard case let .notifyTestResult(trId, trOk, trSummary, trResults) = decodedTestResult else {
            return XCTFail("Expected .notifyTestResult")
        }
        XCTAssertEqual(trId, "req-test-2")
        XCTAssertTrue(trOk)
        XCTAssertEqual(trSummary, "已向 2/2 个渠道发送测试消息")
        XCTAssertEqual(trResults.count, 2)
        XCTAssertEqual(trResults[0].kind, "dingtalk_stream")
        XCTAssertEqual(trResults[0].statusCode, 200)
        XCTAssertEqual(trResults[0].latencyMs, 142)
        XCTAssertEqual(trResults[1].kind, "dingtalk_stream")

        // IpcServerMessage.localNotification 解码（扁平与嵌套均可）
        let localNotifJson = """
        {
          "type": "local_notification",
          "id": "notif-1",
          "eventKind": "approval_pending",
          "title": "Agent 等待审批",
          "subtitle": "agentBuild",
          "body": "Codex 请求执行 npm test",
          "workspaceId": "ws-1",
          "cwd": "/Users/dev/agentBuild",
          "sessionId": "sess-1",
          "requestId": "req-perm-1",
          "severity": "warn",
          "createdAt": 1760000500000
        }
        """
        let decodedLocal = try JSONDecoder().decode(IpcServerMessage.self, from: Data(localNotifJson.utf8))
        guard case let .localNotification(localPayload) = decodedLocal else {
            return XCTFail("Expected .localNotification")
        }
        XCTAssertEqual(localPayload.id, "notif-1")
        XCTAssertEqual(localPayload.eventKind, "approval_pending")
        XCTAssertEqual(localPayload.workspaceId, "ws-1")
        XCTAssertEqual(localPayload.cwd, "/Users/dev/agentBuild")
        XCTAssertEqual(localPayload.requestId, "req-perm-1")
    }

    // MARK: - 4. LocalNotificationManager (Mock Client, SwiftPM Safe)

    @MainActor
    func testLocalNotificationManagerDeliverAndClickActivationWithoutCrashing() {
        let mockClient = MockNotificationDeliveryClient()
        let manager = LocalNotificationManager(deliveryClient: mockClient)

        var activatedWorkspaceId: String?
        var activatedCwd: String?
        var activatedSessionId: String?
        var activatedRequestId: String?
        manager.onNotificationActivated = { workspaceId, cwd, sessionId, requestId in
            activatedWorkspaceId = workspaceId
            activatedCwd = cwd
            activatedSessionId = sessionId
            activatedRequestId = requestId
        }

        manager.start()
        XCTAssertTrue(mockClient.delegate === manager)
        // start() 不应主动弹权限申请
        XCTAssertTrue(mockClient.requestAuthorizationCalls.isEmpty)

        let payload = LocalNotificationPayload(
            id: "notif-delivery-1",
            eventKind: "stalled_or_red_alert",
            title: "Wave 执行异常",
            subtitle: "Vigil",
            body: "检测到连续 3 次构建失败",
            workspaceId: "ws-vigil",
            cwd: "/Users/dev/vigil",
            sessionId: "sess-9",
            requestId: "req-alert-9",
            severity: "alert",
            createdAt: 1_760_000_900_000
        )

        manager.deliver(payload)
        XCTAssertEqual(mockClient.requestAuthorizationCalls.count, 1)
        XCTAssertEqual(mockClient.deliveredRequests.count, 1)

        let delivered = mockClient.deliveredRequests[0]
        XCTAssertEqual(delivered.identifier, "notif-delivery-1")
        XCTAssertEqual(delivered.content.title, "Wave 执行异常")
        XCTAssertEqual(delivered.content.subtitle, "Vigil")
        XCTAssertEqual(delivered.content.body, "检测到连续 3 次构建失败 · 点击切回原窗口排查")
        XCTAssertEqual(delivered.content.userInfo["workspaceId"] as? String, "ws-vigil")
        XCTAssertEqual(delivered.content.userInfo["cwd"] as? String, "/Users/dev/vigil")
        XCTAssertEqual(delivered.content.userInfo["requestId"] as? String, "req-alert-9")

        // 模拟点击通知回调
        manager.handleActivatedNotification(userInfo: delivered.content.userInfo)
        XCTAssertEqual(activatedWorkspaceId, "ws-vigil")
        XCTAssertEqual(activatedCwd, "/Users/dev/vigil")
        XCTAssertEqual(activatedSessionId, "sess-9")
        XCTAssertEqual(activatedRequestId, "req-alert-9")

        // 默认 SystemLocalNotificationDeliveryClient 在 SwiftPM 测试环境中必须安全 no-op 不崩溃
        let systemManager = LocalNotificationManager()
        systemManager.start()
        systemManager.deliver(payload)
    }

    // MARK: - 5. PulseStore Integration (Presence, Config, Test Result, Local Notification)

    @MainActor
    func testPulseStoreHandlesNotifyMessagesAndLocalNotificationActivation() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase7-store-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let mockDelivery = MockNotificationDeliveryClient()
        let notifManager = LocalNotificationManager(deliveryClient: mockDelivery)
        let sceneMonitor = SceneMuteMonitor()
        var simulatedIdleSeconds: Double = 25

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults,
            sceneMonitor: sceneMonitor,
            localNotificationManager: notifManager,
            idleSecondsProvider: { simulatedIdleSeconds }
        )
        defer { store.setConnectedRunningForTesting(false) }

        // 先灌入两个工作区用于点击通知直达聚焦校验
        let wsJson = """
        [
          {
            "id": "ws-alpha",
            "cwd": "/tmp/alpha",
            "projectName": "alpha",
            "primarySessionId": "s-alpha",
            "isBusy": true,
            "health": "healthy",
            "hasWaitingUser": false,
            "hasVisibleRedAlert": false,
            "lastActivityAt": 1760000100000,
            "agentTypes": ["codex"],
            "waves": []
          },
          {
            "id": "ws-beta",
            "cwd": "/tmp/beta",
            "projectName": "beta",
            "primarySessionId": "s-beta",
            "isBusy": false,
            "health": "alert",
            "hasWaitingUser": false,
            "hasVisibleRedAlert": true,
            "lastActivityAt": 1760000200000,
            "agentTypes": ["claude"],
            "waves": []
          }
        ]
        """
        let workspaces = try JSONDecoder().decode([WorkspaceSummary].self, from: Data(wsJson.utf8))
        store.applySnapshot(sessions: [], workspaces: workspaces)
        store.selectWorkspace("ws-alpha")
        XCTAssertEqual(store.selectedWorkspaceId, "ws-alpha")
        XCTAssertFalse(store.isExpanded)

        // 1. 建连后应主动发送 notify_config_get 与带 presence 字段的 client_focus_state
        store.setConnectedRunningForTesting(true)
        store.handleConnectionStatusChanged(true)

        let focusLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "client_focus_state"
            }
        )
        let focusState = try XCTUnwrap(try decodeJsonObject(focusLine)["state"] as? [String: Any])
        XCTAssertEqual(focusState["presenceState"] as? String, "active")
        XCTAssertEqual(focusState["isScreenLocked"] as? Bool, false)
        XCTAssertEqual(focusState["idleSeconds"] as? Double, 25)

        let configGetLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "notify_config_get"
            }
        )
        XCTAssertNotNil(try decodeJsonObject(configGetLine)["requestId"])

        // 仅 idleSeconds 微小跳动且仍在 active 区间（<60s 保活周期内）时，pushClientFocusState() 不应重复刷包
        let countBeforeJitter = recorder.snapshot().count
        let baseNow = Date()
        simulatedIdleSeconds = 42
        store.pushClientFocusState(now: baseNow.addingTimeInterval(5))
        XCTAssertEqual(recorder.snapshot().count, countBeforeJitter)

        // 活跃态持续超过 60s 保活周期后，即使签名完全不变也必须发送保活心跳刷新 daemon 侧 updatedAt，避免 10 分钟假过期
        store.pushPresenceHeartbeat(now: baseNow.addingTimeInterval(PulseStore.focusKeepaliveIntervalSeconds + 1))
        XCTAssertEqual(recorder.snapshot().count, countBeforeJitter + 1)

        // 保活刚发完，15s 后再次心跳继续去重不刷屏
        let countAfterKeepalive = recorder.snapshot().count
        store.pushPresenceHeartbeat(now: baseNow.addingTimeInterval(PulseStore.focusKeepaliveIntervalSeconds + 16))
        XCTAssertEqual(recorder.snapshot().count, countAfterKeepalive)

        // 锁屏后应立刻切为 away 并推送新的 client_focus_state
        sceneMonitor.apply(.screenLocked)
        store.pushClientFocusState(now: baseNow.addingTimeInterval(PulseStore.focusKeepaliveIntervalSeconds + 20))
        XCTAssertEqual(store.currentPresenceState, "away")
        XCTAssertGreaterThan(recorder.snapshot().count, countAfterKeepalive)

        // 2. saveRemoteNotifyConfig & .notifyConfigSnapshot 更新状态与反馈
        let updatedConfig = RemoteNotifyConfig(
            enabled: true,
            macosLocalNotificationsEnabled: true,
            awayIdleThresholdSec: 180,
            approvalGraceAwaySec: 15,
            approvalGraceActiveSec: 90,
            minWaveDurationSec: 120,
            cooldownSec: 120,
            events: .default,
            quietHours: .default,
            dingtalkStream: DingtalkStreamConfig(
                enabled: true,
                clientId: "ding-store-1",
                targetUserIds: ["staff-store"]
            )
        )
        store.saveRemoteNotifyConfig(updatedConfig)
        XCTAssertTrue(store.notifyActionBusy)

        let updateLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "notify_config_update"
            }
        )
        let updateReqId = try XCTUnwrap(try decodeJsonObject(updateLine)["requestId"] as? String)

        store.handle(
            .notifyConfigSnapshot(
                requestId: updateReqId,
                config: updatedConfig,
                presenceState: "away",
                error: nil
            )
        )
        XCTAssertFalse(store.notifyActionBusy)
        XCTAssertEqual(store.remoteNotifyConfig, updatedConfig)
        XCTAssertEqual(store.currentPresenceState, "away")
        XCTAssertFalse(store.notifyFeedbackIsError)
        XCTAssertEqual(store.notifyFeedbackMessage, "通知配置已保存")

        // 3. sendTestNotification & .notifyTestResult 更新结果列表
        store.sendTestNotification(channelId: "dingtalk_stream")
        XCTAssertTrue(store.notifyActionBusy)

        let testLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "notify_test"
            }
        )
        let testReqId = try XCTUnwrap(try decodeJsonObject(testLine)["requestId"] as? String)

        store.handle(
            .notifyTestResult(
                requestId: testReqId,
                ok: true,
                summary: "钉钉 Stream 互动卡片 测试成功",
                results: [
                    OutboundChannelDispatchResult(
                        channelId: "dingtalk_stream",
                        channelName: "钉钉 Stream 互动卡片",
                        kind: "dingtalk_stream",
                        ok: true,
                        statusCode: 200,
                        latencyMs: 95,
                        error: nil
                    ),
                ]
            )
        )
        XCTAssertFalse(store.notifyActionBusy)
        XCTAssertFalse(store.notifyFeedbackIsError)
        XCTAssertEqual(store.notifyFeedbackMessage, "钉钉 Stream 互动卡片 测试成功")
        XCTAssertEqual(store.lastNotifyTestResults.count, 1)
        XCTAssertEqual(store.lastNotifyTestResults[0].latencyMs, 95)

        // 4. .localNotification 投递 + 点击通知唤醒展开并聚焦到 ws-beta
        let localPayload = LocalNotificationPayload(
            id: "notif-beta",
            eventKind: "stalled_or_red_alert",
            title: "beta 触发红灯",
            body: "测试失败超过阈值",
            workspaceId: "ws-beta",
            cwd: "/tmp/beta",
            severity: "alert",
            createdAt: 1_760_000_999_000
        )
        store.handle(.localNotification(localPayload))
        XCTAssertEqual(mockDelivery.deliveredRequests.count, 1)

        var activationCallbackFired = false
        store.onNotificationActivated = {
            activationCallbackFired = true
        }
        notifManager.handleActivatedNotification(userInfo: mockDelivery.deliveredRequests[0].content.userInfo)

        XCTAssertTrue(activationCallbackFired)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-beta")
        XCTAssertTrue(store.isExpanded)
    }

    // MARK: - 6. SettingsView Automation Tab Offscreen Render Check

    @MainActor
    func testSettingsAutomationTabWithRemoteNotifyRendersOffscreen() {
        let store = PulseStore(userDefaults: makeIsolatedDefaults())
        let accessibilityMonitor = AccessibilityTrustMonitor()
        let loginItemModel = LoginItemStatusModel()
        let view = SettingsView(
            store: store,
            accessibilityMonitor: accessibilityMonitor,
            loginItemModel: loginItemModel,
            initialTab: .islandScreen
        )
        .frame(width: 900, height: 720)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 900, height: 720)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 900)
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }

    // MARK: - 7. DingtalkStreamConfig Encode/Decode & Offscreen Expanded Render

    func testDingtalkStreamConfigEncodeDecodeAndBackwardCompatibility() throws {
        // 1. 旧版含已废弃 "channels": [...] 且不含 dingtalkStream 的遗留 JSON 必须无报错解码（零崩溃向后兼容）
        let legacyJson = """
        {
          "enabled": true,
          "macosLocalNotificationsEnabled": false,
          "awayIdleThresholdSec": 300,
          "approvalGraceAwaySec": 5,
          "approvalGraceActiveSec": 60,
          "minWaveDurationSec": 120,
          "cooldownSec": 180,
          "events": {
            "approval_pending": true,
            "stalled_or_red_alert": true,
            "long_wave_settled": true
          },
          "quietHours": {
            "enabled": false,
            "startHour": 23,
            "endHour": 8
          },
          "channels": [
            {
              "id": "ch-legacy-feishu",
              "kind": "feishu",
              "name": "旧飞书群",
              "enabled": true,
              "webhookUrl": "https://open.feishu.cn/open-apis/bot/v2/hook/legacy"
            }
          ]
        }
        """
        let legacyConfig = try JSONDecoder().decode(RemoteNotifyConfig.self, from: Data(legacyJson.utf8))
        XCTAssertTrue(legacyConfig.enabled)
        XCTAssertEqual(legacyConfig.awayIdleThresholdSec, 300)
        XCTAssertNil(legacyConfig.dingtalkStream)
        XCTAssertEqual(legacyConfig.resolvedDingtalkStream, .default)
        XCTAssertFalse(legacyConfig.resolvedDingtalkStream.enabled)
        XCTAssertNil(legacyConfig.resolvedDingtalkStream.clientId)
        XCTAssertNil(legacyConfig.resolvedDingtalkStream.clientSecret)
        XCTAssertNil(legacyConfig.resolvedDingtalkStream.cardTemplateId)
        XCTAssertNil(legacyConfig.resolvedDingtalkStream.robotCode)
        XCTAssertEqual(legacyConfig.resolvedDingtalkStream.targetUserIds, [])
        XCTAssertEqual(legacyConfig.resolvedDingtalkStream.targetOpenConversationIds, [])
        XCTAssertFalse(legacyConfig.resolvedDingtalkStream.allowHighRiskRemoteAllow)
        XCTAssertEqual(legacyConfig.resolvedDingtalkStream.tokenTtlSec, 120)

        let legacyEncoded = try encodeToJsonObject(legacyConfig)
        XCTAssertNil(legacyEncoded["dingtalkStream"])
        XCTAssertNil(legacyEncoded["channels"])

        // 2. 含完整 dingtalkStream 的 RemoteNotifyConfig 编解码往返
        let streamConfig = DingtalkStreamConfig(
            enabled: true,
            clientId: "dingapp-123",
            clientSecret: "${DINGTALK_STREAM_SECRET}",
            cardTemplateId: "tpl-abc123.schema",
            robotCode: "dingrobot-123",
            targetUserIds: ["staff-001", "staff-002"],
            targetOpenConversationIds: ["cid-xyz"],
            allowHighRiskRemoteAllow: true,
            tokenTtlSec: 180
        )
        let fullConfig = RemoteNotifyConfig(
            enabled: true,
            dingtalkStream: streamConfig
        )
        let encodedData = try JSONEncoder().encode(fullConfig)
        let decodedFull = try JSONDecoder().decode(RemoteNotifyConfig.self, from: encodedData)
        XCTAssertEqual(decodedFull.dingtalkStream, streamConfig)
        XCTAssertEqual(decodedFull.resolvedDingtalkStream, streamConfig)

        // 3. 部分字段缺失时的容错解码
        let partialStreamJson = """
        {
          "enabled": true,
          "dingtalkStream": {
            "enabled": true,
            "clientId": "ding-partial"
          }
        }
        """
        let decodedPartial = try JSONDecoder().decode(RemoteNotifyConfig.self, from: Data(partialStreamJson.utf8))
        let partialStream = try XCTUnwrap(decodedPartial.dingtalkStream)
        XCTAssertTrue(partialStream.enabled)
        XCTAssertEqual(partialStream.clientId, "ding-partial")
        XCTAssertNil(partialStream.clientSecret)
        XCTAssertNil(partialStream.cardTemplateId)
        XCTAssertNil(partialStream.robotCode)
        XCTAssertEqual(partialStream.targetUserIds, [])
        XCTAssertEqual(partialStream.targetOpenConversationIds, [])
        XCTAssertFalse(partialStream.allowHighRiskRemoteAllow)
        XCTAssertEqual(partialStream.tokenTtlSec, 120)

        // 4. OutboundChannelDispatchResult 兼容 kind == "dingtalk_stream"
        let dispatchJson = """
        {
          "type": "notify_test_result",
          "requestId": "req-dt-stream",
          "ok": true,
          "summary": "钉钉互动卡片发送成功",
          "results": [
            {
              "channelId": "dingtalk_stream",
              "channelName": "钉钉 Stream 互动卡片",
              "kind": "dingtalk_stream",
              "ok": true,
              "statusCode": 200,
              "latencyMs": 88
            }
          ]
        }
        """
        let decodedResult = try JSONDecoder().decode(IpcServerMessage.self, from: Data(dispatchJson.utf8))
        guard case let .notifyTestResult(_, ok, _, results) = decodedResult else {
            return XCTFail("Expected .notifyTestResult")
        }
        XCTAssertTrue(ok)
        XCTAssertEqual(results.count, 1)
        XCTAssertEqual(results[0].kind, "dingtalk_stream")
        XCTAssertEqual(results[0].channelId, "dingtalk_stream")
    }

    @MainActor
    func testSettingsAutomationTabWithDingtalkStreamExpandedRendersOffscreenAndMeetsMacOS26Hygiene() throws {
        let store = PulseStore(userDefaults: makeIsolatedDefaults())
        let config = RemoteNotifyConfig(
            enabled: true,
            dingtalkStream: DingtalkStreamConfig(
                enabled: true,
                clientId: "ding-app-render",
                clientSecret: "${DINGTALK_SECRET}",
                cardTemplateId: "abcd1234.schema",
                robotCode: "ding-robot",
                targetUserIds: ["staff-alpha", "staff-beta"],
                targetOpenConversationIds: [],
                allowHighRiskRemoteAllow: true,
                tokenTtlSec: 300
            )
        )
        store.handle(
            .notifyConfigSnapshot(
                requestId: nil,
                config: config,
                presenceState: "away",
                error: nil
            )
        )

        let view = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            initialTab: .islandScreen
        )
        .frame(width: 900, height: 960)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 900, height: 960)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 900)
        XCTAssertGreaterThan(host.fittingSize.height, 0)

        // macOS 26 视觉红线静态检查
        let settingsViewURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/SettingsView.swift")
        let content = try String(contentsOf: settingsViewURL, encoding: .utf8)
        let codeBody = content
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")
        for forbidden in [".blur(", ".compositingGroup(", ".transition(.move(edge: .top))", "matchedGeometryEffect"] {
            XCTAssertFalse(codeBody.contains(forbidden), "SettingsView.swift 不得包含禁用修饰符 \(forbidden)")
        }
    }
}
