import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class LocalHooksAuditUITests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "LocalHooksAuditUITests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private final class IpcLineRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []

        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }

        func count() -> Int {
            lock.lock()
            defer { lock.unlock() }
            return lines.count
        }

        func last() -> String? {
            lock.lock()
            defer { lock.unlock() }
            return lines.last
        }
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    @MainActor
    private func renderOffscreen<V: View>(_ view: V, width: CGFloat = 720) -> CGImage? {
        let wrapped = view
            .padding(20)
            .frame(width: width, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: wrapped)
        renderer.scale = 1.0
        return renderer.cgImage
    }

    private func makeSampleItems() -> [LocalHookItem] {
        [
            LocalHookItem(
                id: "ext-stop-blocker",
                name: "ralph-stop-gate",
                agentType: "claude",
                originKind: .plugin,
                pluginName: "ralph-wiggum",
                status: .active,
                isVigil: false,
                events: ["Stop", "PreToolUse"],
                matchers: ["Bash", "Edit"],
                commandPreview: "node ~/.claude/plugins/ralph/stop-gate.mjs",
                scriptPath: "~/.claude/plugins/ralph/stop-gate.mjs",
                configPath: "/Users/demo/.claude/settings.json",
                displayConfigPath: "~/.claude/settings.json",
                entryCount: 2,
                riskLevel: .high,
                conflicts: [
                    LocalHookConflictInfo(
                        code: "stop_blocking_risk",
                        level: .high,
                        label: "可能阻断结束",
                        reason: "注册了 Stop Hook，可能拦截会话正常完成并影响完成状态识别"
                    ),
                ],
                canMute: true,
                canUninstall: true,
                note: "插件升级后可能会重新写入该配置"
            ),
            LocalHookItem(
                id: "ext-warn-overlap",
                name: "context-reminder",
                agentType: "codex",
                originKind: .userConfig,
                status: .active,
                isVigil: false,
                events: ["PreCompact"],
                matchers: ["*"],
                commandPreview: "~/.codex/hooks/remind.sh",
                configPath: "/Users/demo/.codex/hooks.json",
                displayConfigPath: "~/.codex/hooks.json",
                entryCount: 1,
                riskLevel: .warn,
                conflicts: [
                    LocalHookConflictInfo(
                        code: "compact_overlap",
                        level: .warn,
                        label: "压缩提醒重叠",
                        reason: "与 Vigil 上下文整理提醒触发时机重合"
                    ),
                ],
                canMute: true,
                canUninstall: true
            ),
            LocalHookItem(
                id: "ext-muted-pi",
                name: "pi-auto-lint",
                agentType: "pi",
                originKind: .piExtension,
                status: .muted,
                isVigil: false,
                events: ["PostToolUse"],
                matchers: ["Write"],
                commandPreview: "npx eslint --fix",
                configPath: "/Users/demo/.pi/agent/extensions/auto-lint.ts",
                displayConfigPath: "~/.pi/agent/extensions/auto-lint.ts",
                entryCount: 1,
                riskLevel: .info,
                conflicts: [
                    LocalHookConflictInfo(
                        code: "post_tool_delay",
                        level: .info,
                        label: "轻微耗时",
                        reason: "每次写文件后会触发额外 lint 检查"
                    ),
                ],
                mutedAt: 1_797_570_000_000,
                canMute: true,
                canUninstall: true
            ),
            LocalHookItem(
                id: "vigil-claude-beacon",
                name: "vigil-hook",
                agentType: "claude",
                originKind: .vigil,
                status: .active,
                isVigil: true,
                events: ["PreToolUse", "PostToolUse", "Stop"],
                matchers: ["*"],
                commandPreview: "/Applications/Vigil.app/Contents/MacOS/vigil-hook",
                configPath: "/Users/demo/.claude/settings.json",
                displayConfigPath: "~/.claude/settings.json",
                entryCount: 3,
                riskLevel: .none,
                conflicts: [],
                canMute: false,
                canUninstall: false
            ),
        ]
    }

    private func makeSampleSnapshot() -> LocalHooksSnapshot {
        LocalHooksSnapshot(
            scannedAt: 1_797_574_000_000,
            summary: LocalHooksSummary(
                totalCount: 4,
                externalCount: 3,
                vigilCount: 1,
                mutedCount: 1,
                conflictCount: 2,
                blockingStopCount: 1
            ),
            items: makeSampleItems()
        )
    }

    // MARK: - 1. DTO & IPC Protocol Round-Trip

    func testLocalHooksDtoAndIpcMessagesEncodeDecodeRoundTrip() throws {
        let updateJson = """
        {
          "type": "local_hooks_update",
          "ts": 1797574000000,
          "snapshot": {
            "scannedAt": 1797574000000,
            "summary": {
              "totalCount": 2,
              "externalCount": 1,
              "vigilCount": 1,
              "mutedCount": 0,
              "conflictCount": 1,
              "blockingStopCount": 1
            },
            "items": [
              {
                "id": "hook-1",
                "name": "stop-blocker",
                "agentType": "claude",
                "originKind": "plugin",
                "pluginName": "ralph",
                "status": "active",
                "isVigil": false,
                "events": ["Stop"],
                "matchers": ["*"],
                "commandPreview": "node stop.js",
                "scriptPath": "~/.claude/stop.js",
                "configPath": "/Users/demo/.claude/settings.json",
                "displayConfigPath": "~/.claude/settings.json",
                "entryCount": 1,
                "riskLevel": "high",
                "conflicts": [
                  {
                    "code": "stop_blocking",
                    "level": "high",
                    "label": "可能阻断结束",
                    "reason": "会拦截 Stop 生命周期"
                  }
                ],
                "canMute": true,
                "canUninstall": true,
                "note": "插件更新会重写"
              }
            ]
          }
        }
        """

        let decodedUpdate = try JSONDecoder().decode(IpcServerMessage.self, from: Data(updateJson.utf8))
        guard case let .localHooksUpdate(snapshot, ts) = decodedUpdate else {
            return XCTFail("Expected .localHooksUpdate")
        }
        XCTAssertEqual(ts, 1_797_574_000_000)
        XCTAssertEqual(snapshot.summary.totalCount, 2)
        XCTAssertEqual(snapshot.summary.blockingStopCount, 1)
        XCTAssertEqual(snapshot.items.count, 1)
        XCTAssertEqual(snapshot.items[0].originKind, .plugin)
        XCTAssertEqual(snapshot.items[0].pluginName, "ralph")
        XCTAssertEqual(snapshot.items[0].riskLevel, .high)
        XCTAssertEqual(snapshot.items[0].conflicts.first?.label, "可能阻断结束")

        let mutateResultJson = """
        {
          "type": "local_hooks_mutate_result",
          "ts": 1797574005000,
          "result": {
            "ok": true,
            "action": "mute",
            "hookId": "hook-1",
            "message": "已屏蔽 stop-blocker，可随时恢复",
            "snapshot": {
              "scannedAt": 1797574005000,
              "summary": {
                "totalCount": 2,
                "externalCount": 1,
                "vigilCount": 1,
                "mutedCount": 1,
                "conflictCount": 0,
                "blockingStopCount": 0
              },
              "items": []
            }
          }
        }
        """

        let decodedMutate = try JSONDecoder().decode(IpcServerMessage.self, from: Data(mutateResultJson.utf8))
        guard case let .localHooksMutateResult(result, mutateTs) = decodedMutate else {
            return XCTFail("Expected .localHooksMutateResult")
        }
        XCTAssertEqual(mutateTs, 1_797_574_005_000)
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.action, .mute)
        XCTAssertEqual(result.hookId, "hook-1")
        XCTAssertEqual(result.message, "已屏蔽 stop-blocker，可随时恢复")
        XCTAssertEqual(result.snapshot.summary.mutedCount, 1)

        let refreshData = try JSONEncoder().encode(IpcClientMessage.localHooksRefresh)
        let refreshObj = try XCTUnwrap(JSONSerialization.jsonObject(with: refreshData) as? [String: Any])
        XCTAssertEqual(refreshObj["type"] as? String, "local_hooks_refresh")

        let mutateData = try JSONEncoder().encode(
            IpcClientMessage.localHooksMutate(hookId: "hook-1", action: .restore)
        )
        let mutateObj = try XCTUnwrap(JSONSerialization.jsonObject(with: mutateData) as? [String: Any])
        XCTAssertEqual(mutateObj["type"] as? String, "local_hooks_mutate")
        XCTAssertEqual(mutateObj["hookId"] as? String, "hook-1")
        XCTAssertEqual(mutateObj["action"] as? String, "restore")
    }

    // MARK: - 2. Presentation Filtering, Labels & Risk Badges

    func testLocalHooksPresentationFilteringOriginAndRiskBadge() {
        let items = makeSampleItems()

        let external = LocalHooksPresentation.filterItems(items, tab: .external)
        XCTAssertEqual(external.map(\.id), ["ext-stop-blocker", "ext-warn-overlap", "ext-muted-pi"])

        let conflicts = LocalHooksPresentation.filterItems(items, tab: .conflicts)
        XCTAssertEqual(conflicts.map(\.id), ["ext-stop-blocker", "ext-warn-overlap"])

        let muted = LocalHooksPresentation.filterItems(items, tab: .muted)
        XCTAssertEqual(muted.map(\.id), ["ext-muted-pi"])

        let all = LocalHooksPresentation.filterItems(items, tab: .all)
        XCTAssertEqual(all.count, 4)

        XCTAssertEqual(LocalHooksPresentation.originLabel(for: items[0]), "插件 · ralph-wiggum")
        XCTAssertEqual(LocalHooksPresentation.originLabel(for: items[1]), "外部配置")
        XCTAssertEqual(LocalHooksPresentation.originLabel(for: items[2]), "Pi 扩展")
        XCTAssertEqual(LocalHooksPresentation.originLabel(for: items[3]), "Vigil 自身")

        let pluginNoName = LocalHookItem(
            id: "plugin-no-name",
            name: "unnamed",
            agentType: "claude",
            originKind: .plugin
        )
        XCTAssertEqual(LocalHooksPresentation.originLabel(for: pluginNoName), "插件 Hook")

        let highMeta = LocalHooksPresentation.riskBadgeMeta(for: items[0])
        XCTAssertEqual(highMeta?.title, "可能阻断结束")
        XCTAssertEqual(highMeta?.tint, PulsePalette.coral)

        let warnMeta = LocalHooksPresentation.riskBadgeMeta(for: items[1])
        XCTAssertEqual(warnMeta?.title, "压缩提醒重叠")
        XCTAssertEqual(warnMeta?.tint, PulsePalette.amber)

        // Muted & Vigil/Info items should not emit risk badges
        XCTAssertNil(LocalHooksPresentation.riskBadgeMeta(for: items[2]))
        XCTAssertNil(LocalHooksPresentation.riskBadgeMeta(for: items[3]))
    }

    // MARK: - 3. PulseStore Refresh, Mutate, In-Flight & Ack Handling

    @MainActor
    func testPulseStoreLocalHooksRefreshMutateAndAckFlow() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-local-hooks-\(UUID().uuidString).sock")
        let recorder = IpcLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )

        // Disconnected refreshLocalHooks is a no-op
        store.refreshLocalHooks()
        XCTAssertFalse(store.isLocalHooksLoading)
        XCTAssertEqual(recorder.count(), 0)

        // Connected refreshLocalHooks sets loading and emits local_hooks_refresh
        store.handleConnectionStatusChanged(true)
        let baselineCount = recorder.count()
        store.refreshLocalHooks()
        XCTAssertTrue(store.isLocalHooksLoading)
        XCTAssertEqual(recorder.count(), baselineCount + 1)
        let refreshObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(refreshObj["type"] as? String, "local_hooks_refresh")

        // Server pushes snapshot
        let snapshot = makeSampleSnapshot()
        store.handle(.localHooksUpdate(snapshot: snapshot, ts: 1_797_574_001_000))
        XCTAssertFalse(store.isLocalHooksLoading)
        XCTAssertEqual(store.localHooksSnapshot, snapshot)

        // mutateLocalHook tracks inFlightLocalHookIds and deduplicates repeated requests
        store.mutateLocalHook(hookId: "ext-stop-blocker", action: .mute)
        XCTAssertTrue(store.inFlightLocalHookIds.contains("ext-stop-blocker"))
        let afterFirstMutateCount = recorder.count()
        let muteObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(muteObj["type"] as? String, "local_hooks_mutate")
        XCTAssertEqual(muteObj["hookId"] as? String, "ext-stop-blocker")
        XCTAssertEqual(muteObj["action"] as? String, "mute")

        store.mutateLocalHook(hookId: "ext-stop-blocker", action: .mute)
        XCTAssertEqual(recorder.count(), afterFirstMutateCount)

        // Mutate result clears inFlight, updates snapshot and feedback
        let updatedSnapshot = LocalHooksSnapshot(
            scannedAt: 1_797_574_002_000,
            summary: LocalHooksSummary(
                totalCount: 4,
                externalCount: 3,
                vigilCount: 1,
                mutedCount: 2,
                conflictCount: 1,
                blockingStopCount: 0
            ),
            items: makeSampleItems()
        )
        store.handle(
            .localHooksMutateResult(
                result: LocalHookMutationResult(
                    ok: true,
                    action: .mute,
                    hookId: "ext-stop-blocker",
                    message: "已屏蔽 ralph-stop-gate",
                    snapshot: updatedSnapshot
                ),
                ts: 1_797_574_002_000
            )
        )
        XCTAssertFalse(store.inFlightLocalHookIds.contains("ext-stop-blocker"))
        XCTAssertEqual(store.localHooksSnapshot, updatedSnapshot)
        XCTAssertEqual(store.localHooksFeedbackMessage, "已屏蔽 ralph-stop-gate")
        XCTAssertFalse(store.localHooksFeedbackIsError)

        store.dismissLocalHooksFeedback()
        XCTAssertNil(store.localHooksFeedbackMessage)
        XCTAssertFalse(store.localHooksFeedbackIsError)

        // Ack error handling for local_hooks_refresh & local_hooks_mutate
        store.refreshLocalHooks()
        XCTAssertTrue(store.isLocalHooksLoading)
        store.handle(.ack(requestType: "local_hooks_refresh", ok: false, detail: "扫描权限受限", ts: 1_797_574_003_000))
        XCTAssertFalse(store.isLocalHooksLoading)
        XCTAssertEqual(store.localHooksFeedbackMessage, "扫描权限受限")
        XCTAssertTrue(store.localHooksFeedbackIsError)

        store.mutateLocalHook(hookId: "ext-warn-overlap", action: .uninstall)
        XCTAssertTrue(store.inFlightLocalHookIds.contains("ext-warn-overlap"))
        store.handle(.ack(requestType: "local_hooks_mutate", ok: false, detail: "写入配置文件失败", ts: 1_797_574_004_000))
        XCTAssertTrue(store.inFlightLocalHookIds.isEmpty)
        XCTAssertEqual(store.localHooksFeedbackMessage, "写入配置文件失败")
        XCTAssertTrue(store.localHooksFeedbackIsError)
    }

    // MARK: - 4. Offscreen ImageRenderer & Static SwiftUI Hygiene Guard

    @MainActor
    func testLocalHooksSectionViewRendersOffscreenAcrossStates() {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-local-hooks-render-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )

        // Initial unscanned state
        XCTAssertNotNil(renderOffscreen(LocalHooksSectionView(store: store)))

        // Rich snapshot across all tabs, expanded row & inline uninstall confirm
        store.applyLocalHooksUpdateForTesting(makeSampleSnapshot())
        XCTAssertNotNil(
            renderOffscreen(
                LocalHooksSectionView(
                    store: store,
                    initialTab: .external,
                    initialExpandedHookIds: ["ext-stop-blocker"],
                    initialConfirmUninstallHookId: "ext-warn-overlap"
                )
            )
        )
        XCTAssertNotNil(renderOffscreen(LocalHooksSectionView(store: store, initialTab: .conflicts)))
        XCTAssertNotNil(renderOffscreen(LocalHooksSectionView(store: store, initialTab: .muted)))
        XCTAssertNotNil(
            renderOffscreen(
                LocalHooksSectionView(
                    store: store,
                    initialTab: .all,
                    initialExpandedHookIds: ["vigil-claude-beacon"]
                )
            )
        )

        // Empty state
        store.applyLocalHooksUpdateForTesting(LocalHooksSnapshot())
        XCTAssertNotNil(renderOffscreen(LocalHooksSectionView(store: store, initialTab: .external)))
        XCTAssertNotNil(renderOffscreen(LocalHooksSectionView(store: store, initialTab: .conflicts)))
    }

    @MainActor
    func testLocalHooksSectionViewProgressiveDisclosureAndConflictFirstOrdering() {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-local-hooks-pagination-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )

        var manyItems: [LocalHookItem] = (0..<15).map { idx in
            let risk: LocalHookRiskLevel = idx == 12 ? .high : (idx == 9 ? .warn : .none)
            let status: LocalHookStatus = idx == 14 ? .muted : .active
            return LocalHookItem(
                id: "ext-many-\(idx)",
                name: "hook-\(idx)",
                agentType: "claude",
                originKind: .userConfig,
                status: status,
                isVigil: false,
                events: ["PreToolUse"],
                matchers: ["*"],
                commandPreview: "echo \(idx)",
                configPath: "/Users/demo/.claude/settings.json",
                displayConfigPath: "~/.claude/settings.json",
                entryCount: 1,
                riskLevel: risk,
                conflicts: [],
                canMute: true,
                canUninstall: true
            )
        }
        manyItems.append(
            LocalHookItem(
                id: "vigil-last",
                name: "vigil-hook",
                agentType: "claude",
                originKind: .vigil,
                status: .active,
                isVigil: true,
                events: ["Stop"],
                matchers: ["*"],
                commandPreview: "vigil-hook",
                configPath: "/Users/demo/.claude/settings.json",
                displayConfigPath: "~/.claude/settings.json",
                entryCount: 1,
                riskLevel: .none,
                conflicts: [],
                canMute: false,
                canUninstall: false
            )
        )

        // Verify deterministic conflict-first ordering: high -> warn -> active -> muted -> Vigil
        let orderedAll = LocalHooksPresentation.filterItems(manyItems, tab: .all)
        XCTAssertEqual(orderedAll.first?.id, "ext-many-12")
        XCTAssertEqual(orderedAll[1].id, "ext-many-9")
        XCTAssertEqual(orderedAll[orderedAll.count - 2].id, "ext-many-14")
        XCTAssertEqual(orderedAll.last?.id, "vigil-last")

        let snapshot = LocalHooksSnapshot(
            scannedAt: 1_797_574_010_000,
            summary: LocalHooksSummary(
                totalCount: manyItems.count,
                externalCount: 15,
                vigilCount: 1,
                mutedCount: 1,
                conflictCount: 2,
                blockingStopCount: 1
            ),
            items: manyItems
        )
        store.applyLocalHooksUpdateForTesting(snapshot)

        XCTAssertEqual(LocalHooksSectionView.defaultVisibleHookLimit, 6)
        XCTAssertEqual(LocalHooksSectionView.conflictTabVisibleLimit, 12)
        XCTAssertNotNil(renderOffscreen(LocalHooksSectionView(store: store, initialTab: .external)))
        XCTAssertNotNil(renderOffscreen(LocalHooksSectionView(store: store, initialTab: .conflicts)))
    }

    func testLocalHooksSectionViewHasNoForbiddenSwiftUITokens() throws {
        let viewFile = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/LocalHooksSectionView.swift")

        let source = try String(contentsOf: viewFile, encoding: .utf8)
        let forbiddenTokens = [
            ".blur(",
            ".compositingGroup(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
            "LazyVStack",
            "LinearGradient",
            ".textSelection(.enabled)",
            ".menuStyle(.borderlessButton)",
            "withAnimation",
            "TimelineView",
            ".onHover",
        ]

        for token in forbiddenTokens {
            XCTAssertFalse(
                source.contains(token),
                "LocalHooksSectionView.swift 不得包含禁用 SwiftUI 修饰符或 API: \(token)"
            )
        }
    }
}
