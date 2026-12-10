import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Phase7RemoteApprovalTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Phase7RemoteApprovalTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    @MainActor
    private func makeIsolatedStore() -> PulseStore {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase7-remote-approval-\(UUID().uuidString).sock")
        return PulseStore(socketPath: client.socketPath, client: client, userDefaults: defaults)
    }

    private func encodeToJsonObject(_ value: some Encodable) throws -> [String: Any] {
        let data = try JSONEncoder().encode(value)
        let raw = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(raw as? [String: Any])
    }

    private func makePermissionRequest(
        id: String,
        expiresAt: Double = 0
    ) -> InteractionRequest {
        InteractionRequest(
            requestId: id,
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-remote-1",
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild",
            toolName: "Bash",
            createdAt: 1_760_000_000_000,
            expiresAt: expiresAt,
            command: "rm -rf /tmp/build-cache",
            reason: "清理临时构建缓存",
            origin: .vigilPolicyHook,
            transport: .protocolHook,
            presentationMode: .policyGate
        )
    }

    // MARK: - 1. IpcServerMessage.interactionRemoteNotified Decoding

    func testInteractionRemoteNotifiedMessageDecodingFlatAndNested() throws {
        let flatJson = """
        {
          "type": "interaction_remote_notified",
          "requestId": "req-remote-1",
          "channels": ["feishu", "dingtalk"],
          "supportsRemoteDecision": false,
          "sentAt": 1760000123456
        }
        """
        let flatMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(flatJson.utf8))
        guard case let .interactionRemoteNotified(flatPayload) = flatMsg else {
            return XCTFail("Expected .interactionRemoteNotified, got \(flatMsg)")
        }
        XCTAssertEqual(flatPayload.requestId, "req-remote-1")
        XCTAssertEqual(flatPayload.channels, ["feishu", "dingtalk"])
        XCTAssertFalse(flatPayload.supportsRemoteDecision)
        XCTAssertEqual(flatPayload.sentAt, 1_760_000_123_456)

        let nestedJson = """
        {
          "type": "interaction_remote_notified",
          "payload": {
            "requestId": "req-remote-2",
            "channels": ["wecom"],
            "supportsRemoteDecision": false,
            "sentAt": 1760000222000
          }
        }
        """
        let nestedMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(nestedJson.utf8))
        guard case let .interactionRemoteNotified(nestedPayload) = nestedMsg else {
            return XCTFail("Expected .interactionRemoteNotified, got \(nestedMsg)")
        }
        XCTAssertEqual(nestedPayload.requestId, "req-remote-2")
        XCTAssertEqual(nestedPayload.channels, ["wecom"])
        XCTAssertFalse(nestedPayload.supportsRemoteDecision)
        XCTAssertEqual(nestedPayload.sentAt, 1_760_000_222_000)
    }

    // MARK: - 2. PulseStore Lifecycle: Write & Cleanup

    @MainActor
    func testPulseStoreTracksAndCleansRemoteNotifiedAcrossResolvedRespondAndPrune() {
        let store = makeIsolatedStore()

        // A. 写入并在 interactionResolved 时自动清理
        let reqResolved = makePermissionRequest(id: "req-resolved-1")
        store.handle(.interactionPrompt(request: reqResolved, ts: 1_760_000_000_000))
        let payloadResolved = InteractionRemoteNotifiedPayload(
            requestId: "req-resolved-1",
            channels: ["feishu"],
            supportsRemoteDecision: false,
            sentAt: 1_760_000_001_000
        )
        store.handle(.interactionRemoteNotified(payloadResolved))
        XCTAssertEqual(store.remoteNotifiedByRequestId["req-resolved-1"], payloadResolved)

        store.handle(.interactionResolved(requestId: "req-resolved-1", action: .allow, ts: 1_760_000_002_000))
        XCTAssertNil(store.remoteNotifiedByRequestId["req-resolved-1"])

        // B. 桌面端主动提交响应时自动清理
        let reqDesktop = makePermissionRequest(id: "req-desktop-1")
        store.handle(.interactionPrompt(request: reqDesktop, ts: 1_760_000_003_000))
        store.handle(.interactionRemoteNotified(
            InteractionRemoteNotifiedPayload(
                requestId: "req-desktop-1",
                channels: ["feishu"],
                supportsRemoteDecision: false,
                sentAt: 1_760_000_004_000
            )
        ))
        XCTAssertNotNil(store.remoteNotifiedByRequestId["req-desktop-1"])

        store.respondToInteraction(InteractionResponse(requestId: "req-desktop-1", action: .deny, reason: "桌面拒绝"))
        XCTAssertNil(store.remoteNotifiedByRequestId["req-desktop-1"])

        // C. pruneExpiredInteractions() 自动清理已过期请求对应的记录，保留未过期记录
        let soonMs = (Date().timeIntervalSince1970 + 0.05) * 1000
        let farMs = (Date().timeIntervalSince1970 + 120) * 1000
        let expiringReq = makePermissionRequest(id: "req-expire-1", expiresAt: soonMs)
        let activeReq = makePermissionRequest(id: "req-active-1", expiresAt: farMs)

        store.enqueueInteraction(expiringReq)
        store.enqueueInteraction(activeReq)
        store.handle(.interactionRemoteNotified(
            InteractionRemoteNotifiedPayload(
                requestId: "req-expire-1",
                channels: ["wecom"],
                supportsRemoteDecision: false,
                sentAt: 1_760_000_005_000
            )
        ))
        store.handle(.interactionRemoteNotified(
            InteractionRemoteNotifiedPayload(
                requestId: "req-active-1",
                channels: ["dingtalk"],
                supportsRemoteDecision: false,
                sentAt: 1_760_000_005_500
            )
        ))

        let exp = expectation(description: "wait for expiringReq to expire")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            exp.fulfill()
        }
        wait(for: [exp], timeout: 1.0)

        store.pruneExpiredInteractions()
        XCTAssertNil(store.remoteNotifiedByRequestId["req-expire-1"])
        XCTAssertNotNil(store.remoteNotifiedByRequestId["req-active-1"])
    }

    // MARK: - 3. InteractionPromptCard Badge & AutomationSettingsTab Offscreen Render + macOS 26 Hygiene

    @MainActor
    func testInteractionPromptCardWithRemoteNotifiedBadgeAndSettingsTabRenderOffscreen() throws {
        let multiChannelSpec = InteractionPromptCard.remoteNotifiedBadgeSpec(
            for: InteractionRemoteNotifiedPayload(
                requestId: "req-1",
                channels: ["钉钉值守", "飞书值守"],
                supportsRemoteDecision: true,
                sentAt: 1_760_000_010_000
            )
        )
        XCTAssertEqual(multiChannelSpec.title, "已推送远程值守")
        XCTAssertEqual(multiChannelSpec.helpText, "已推送至：钉钉值守、飞书值守")

        let notifyOnlySpec = InteractionPromptCard.remoteNotifiedBadgeSpec(
            for: InteractionRemoteNotifiedPayload(
                requestId: "req-2",
                channels: ["企业微信"],
                supportsRemoteDecision: false,
                sentAt: 1_760_000_010_000
            )
        )
        XCTAssertEqual(notifyOnlySpec.title, "已推送远程值守")
        XCTAssertEqual(notifyOnlySpec.helpText, "已推送至：企业微信")

        let store = makeIsolatedStore()
        let req = makePermissionRequest(id: "req-card-remote")
        let remotePayload = InteractionRemoteNotifiedPayload(
            requestId: req.requestId,
            channels: ["钉钉"],
            supportsRemoteDecision: false,
            sentAt: 1_760_000_020_000
        )
        store.handle(.interactionRemoteNotified(remotePayload))

        let cardView = InteractionPromptCard(store: store, requests: [req])
            .frame(width: 460)
            .background(Color.black)
            .environment(store)
            .environment(\.colorScheme, .dark)
        let cardRenderer = ImageRenderer(content: cardView)
        cardRenderer.scale = 2.0
        XCTAssertNotNil(cardRenderer.cgImage, "携带远程值守徽标的 InteractionPromptCard 应能离屏渲染")

        let explicitNotifyCard = InteractionPromptCard(
            store: store,
            requests: [req],
            remoteNotified: InteractionRemoteNotifiedPayload(
                requestId: req.requestId,
                channels: ["飞书"],
                supportsRemoteDecision: false,
                sentAt: 1_760_000_020_000
            )
        )
        .frame(width: 460)
        .background(Color.black)
        .environment(store)
        .environment(\.colorScheme, .dark)
        let explicitRenderer = ImageRenderer(content: explicitNotifyCard)
        explicitRenderer.scale = 2.0
        XCTAssertNotNil(explicitRenderer.cgImage)

        // AutomationSettingsTab 含飞书/企微/钉钉出站渠道配置的离屏渲染
        let enabledNotifyConfig = RemoteNotifyConfig(
            enabled: true,
            channels: [
                OutboundNotifyChannelConfig(
                    id: "ch-feishu",
                    kind: "feishu",
                    name: "值守飞书群",
                    enabled: true,
                    webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
                    secret: "${FEISHU_SECRET}"
                ),
                OutboundNotifyChannelConfig(
                    id: "ch-wecom",
                    kind: "wecom",
                    name: "值守企微群",
                    enabled: true,
                    webhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc"
                ),
                OutboundNotifyChannelConfig(
                    id: "ch-dingtalk",
                    kind: "dingtalk",
                    name: "值守钉钉群",
                    enabled: true,
                    webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=abc",
                    secret: "${DINGTALK_SECRET}"
                ),
            ]
        )
        store.handle(
            .notifyConfigSnapshot(
                requestId: nil,
                config: enabledNotifyConfig,
                presenceState: "away",
                error: nil
            )
        )

        let accessibilityMonitor = AccessibilityTrustMonitor()
        let loginItemModel = LoginItemStatusModel()
        let settingsView = SettingsView(
            store: store,
            accessibilityMonitor: accessibilityMonitor,
            loginItemModel: loginItemModel,
            initialTab: .automation
        )
        .frame(width: 900, height: 820)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: settingsView)
        host.frame = NSRect(x: 0, y: 0, width: 900, height: 820)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 900)
        XCTAssertGreaterThan(host.fittingSize.height, 0)

        // 静态校验修改过的视图文件严禁违反 macOS 26 渲染红线
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views")
        let filesToScan = [
            sourceRoot.appendingPathComponent("InteractionPromptCard.swift"),
            sourceRoot.appendingPathComponent("Settings/SettingsView.swift"),
        ]
        let forbiddenModifiers = [
            ".blur(",
            ".compositingGroup(",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
        ]
        for fileURL in filesToScan {
            let content = try String(contentsOf: fileURL, encoding: .utf8)
            let codeLines = content.components(separatedBy: .newlines).filter { line in
                !line.trimmingCharacters(in: .whitespaces).hasPrefix("//")
            }
            let codeBody = codeLines.joined(separator: "\n")
            for pattern in forbiddenModifiers {
                XCTAssertFalse(
                    codeBody.contains(pattern),
                    "\(fileURL.lastPathComponent) 不得包含禁用修饰符 \(pattern)"
                )
            }
        }
    }
}
