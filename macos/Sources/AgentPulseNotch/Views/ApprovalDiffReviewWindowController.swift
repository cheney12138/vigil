import AppKit
import ApplicationServices
import Observation
import SwiftUI

// ============================================================================
// ApprovalDiffReviewWindowController — 独立轻量只读 Diff 审阅浮窗（审批闭环 + 本轮审阅）
// ----------------------------------------------------------------------------
// 支持两种模式：
//   1. `.approval`：从灵动岛审批卡片点「审阅改动 ↗」弹出，含完整审批决策闭环；
//   2. `.waveReview`：从任务卡「看 Diff ↗」或文件列表点开，提供本轮只读代码改动审阅；
// 测试环境下绝不激活 NSApp、绝不上屏真实窗口。
//
// macOS 26 渲染红线：本文件严禁使用 `.blur(...)`、`.compositingGroup()`、
// `.transition(.move(edge: .top))` 与 `matchedGeometryEffect`。
// ============================================================================

enum ApprovalDiffReviewMode {
    case approval(request: InteractionRequest, targets: [ApprovalGitDiffTarget])
    case waveReview(
        title: String,
        agentType: String,
        workspaceCwd: String,
        changes: [FileChangeSummary],
        silentRisk: SilentRiskReport?,
        preferredAgentType: String?,
        waveStartedAt: Double? = nil,
        onCopyHandoff: (() -> Void)?
    )
    case flightAnchorRollback(
        projectName: String,
        cwd: String,
        checkpointId: String,
        anchorTitle: String,
        capturedAt: Double,
        onRefresh: (() -> Void)?
    )

    static func approval(request: InteractionRequest, target: ApprovalGitDiffTarget) -> ApprovalDiffReviewMode {
        .approval(request: request, targets: [target])
    }
}

enum ApprovalProjectNameSanitizer {
    @MainActor
    static func resolve(
        request: InteractionRequest,
        store: PulseStore,
        repoDisplayName: String? = nil
    ) -> String {
        let raw = request.displayProjectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !raw.isEmpty, raw.lowercased() != "workdir", raw != "未命名项目" {
            return raw
        }
        if let owner = store.owningWorkspace(for: request) {
            let ownerName = owner.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !ownerName.isEmpty, ownerName.lowercased() != "workdir" {
                return ownerName
            }
            if let rootId = owner.externalTaskRequirement?.rootIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rootId.isEmpty {
                return rootId
            }
            if let id = owner.externalTaskRequirement?.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
               !id.isEmpty {
                return id
            }
        }
        if let repoName = repoDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !repoName.isEmpty, repoName.lowercased() != "workdir" {
            return repoName
        }
        let meaningfulTail = request.cwd
            .split(separator: "/")
            .map(String.init)
            .last { $0.lowercased() != "workdir" && !$0.isEmpty }
        if let meaningfulTail {
            return meaningfulTail
        }
        return raw.isEmpty ? "未命名项目" : raw
    }
}

@MainActor
@Observable
final class ApprovalDiffReviewSession {
    static let fullLoadMaxFiles = 40
    static let fullLoadMaxLinesPerFile = 1000
    static let defaultSidebarWidth: CGFloat = 184
    static let minSidebarWidth: CGFloat = 136
    static let maxSidebarWidth: CGFloat = 360
    static let minDiffPaneWidth: CGFloat = 360
    static let sidebarWidthDefaultsKey = "vigil.diffReview.sidebarWidth"
    static let sidebarCollapsedDefaultsKey = "vigil.diffReview.sidebarCollapsed"
    static let splitStepFeedbackTemplate = "请先将改文件/提交与 git push 拆成两步执行：先落盘修改让我审阅 Diff，确认无误后再推送。"

    private static let softWrapExtensions: Set<String> = [
        "md", "markdown", "mdx", "txt", "rst", "adoc", "org", "log",
    ]

    private static var isRunningTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    private let userDefaults: UserDefaults
    private let persistToDefaults: Bool

    var mode: ApprovalDiffReviewMode?
    var request: InteractionRequest?
    var targets: [ApprovalGitDiffTarget] = []
    var target: ApprovalGitDiffTarget? {
        get { targets.first }
        set { targets = newValue.map { [$0] } ?? [] }
    }
    var snapshot: ApprovalRepoDiffSnapshot?
    var originalPathByDisplayPath: [String: String] = [:]
    var waveTargetRepo: String? = nil
    var waveExtraRepoRoots: [String] = []
    var collapsedRepoRoots: Set<String> = []
    var isLoading: Bool = false
    var selectedFilePath: String?
    var feedbackDraft: String = ""
    var isFeedbackComposerVisible: Bool = false
    var isSubmitting: Bool = false
    var isRequestInvalidated: Bool = false
    var isCommandExpanded: Bool = false
    var persistDenyRuleChecked: Bool = false
    var isWindowVisible: Bool = false
    var composerFocusTrigger: Int = 0
    var sidebarWidth: CGFloat
    var isSidebarCollapsed: Bool

    init(userDefaults: UserDefaults = .standard) {
        self.userDefaults = userDefaults
        let allowDefaults = !(Self.isRunningTests && userDefaults === UserDefaults.standard)
        self.persistToDefaults = allowDefaults
        if allowDefaults,
           let rawWidth = userDefaults.object(forKey: Self.sidebarWidthDefaultsKey) as? NSNumber,
           rawWidth.doubleValue > 0 {
            let candidate = CGFloat(rawWidth.doubleValue)
            self.sidebarWidth = min(max(candidate, Self.minSidebarWidth), Self.maxSidebarWidth)
        } else {
            self.sidebarWidth = Self.defaultSidebarWidth
        }
        self.isSidebarCollapsed = allowDefaults
            ? userDefaults.bool(forKey: Self.sidebarCollapsedDefaultsKey)
            : false
    }

    var selectedFile: ApprovalChangedFileItem? {
        guard let files = snapshot?.files, !files.isEmpty else { return nil }
        if let selectedFilePath,
           let matched = files.first(where: { $0.relativePath == selectedFilePath }) {
            return matched
        }
        return files.first
    }

    var totalAddedCount: Int {
        snapshot?.files.reduce(0) { $0 + $1.addedCount } ?? 0
    }

    var totalRemovedCount: Int {
        snapshot?.files.reduce(0) { $0 + $1.removedCount } ?? 0
    }

    var hasFeedbackText: Bool {
        !feedbackDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// 区分「仅点文件生成的空白前缀（如 `请修改 Pay.swift：`）」与「用户真实输入/选定的意见草稿」，
    /// 避免仅点开过前缀而未输入实质内容时阻止审批浮窗在外部处理后自动关闭。
    var hasSubstantiveFeedbackDraft: Bool {
        let trimmed = feedbackDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let lines = trimmed
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !lines.isEmpty else { return false }
        return lines.contains { line in
            !(line.hasPrefix("请修改 ") && line.hasSuffix("："))
                && line != "请修改当前文件："
        }
    }

    func clampedSidebarWidth(_ candidate: CGFloat, availableWidth: CGFloat? = nil) -> CGFloat {
        let maxByViewport = availableWidth.map {
            max(Self.minSidebarWidth, min(Self.maxSidebarWidth, $0 - Self.minDiffPaneWidth))
        } ?? Self.maxSidebarWidth
        return min(max(candidate, Self.minSidebarWidth), maxByViewport)
    }

    func updateSidebarWidth(_ candidate: CGFloat, availableWidth: CGFloat? = nil, persist: Bool = false) {
        let clamped = clampedSidebarWidth(candidate, availableWidth: availableWidth)
        sidebarWidth = clamped
        if persist, persistToDefaults {
            userDefaults.set(Double(clamped), forKey: Self.sidebarWidthDefaultsKey)
        }
    }

    func resetSidebarWidth() {
        sidebarWidth = Self.defaultSidebarWidth
        if persistToDefaults {
            userDefaults.set(Double(Self.defaultSidebarWidth), forKey: Self.sidebarWidthDefaultsKey)
        }
    }

    func toggleSidebar() {
        isSidebarCollapsed.toggle()
        if persistToDefaults {
            userDefaults.set(isSidebarCollapsed, forKey: Self.sidebarCollapsedDefaultsKey)
        }
    }

    static func shouldDefaultSoftWrap(for relativePath: String) -> Bool {
        let ext = URL(fileURLWithPath: relativePath).pathExtension.lowercased()
        return softWrapExtensions.contains(ext)
    }

    func isSoftWrapActive(for file: ApprovalChangedFileItem) -> Bool {
        Self.shouldDefaultSoftWrap(for: file.relativePath)
    }

    func selectFile(_ relativePath: String) {
        selectedFilePath = relativePath
    }

    func toggleRepoCollapsed(_ repoRoot: String) {
        if collapsedRepoRoots.contains(repoRoot) {
            collapsedRepoRoots.remove(repoRoot)
        } else {
            collapsedRepoRoots.insert(repoRoot)
        }
    }

    static func buildFileFeedbackPrefix(for relativePath: String) -> String {
        let trimmed = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseName = URL(fileURLWithPath: trimmed).lastPathComponent
        let displayName = baseName.isEmpty ? trimmed : baseName
        return displayName.isEmpty ? "请修改当前文件：" : "请修改 \(displayName)："
    }

    func prefillFeedback(forFile relativePath: String) {
        let prefix = Self.buildFileFeedbackPrefix(for: relativePath)
        let trimmed = feedbackDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            feedbackDraft = prefix
        } else if !feedbackDraft.contains(prefix) {
            let separator = feedbackDraft.hasSuffix("\n") || feedbackDraft.hasSuffix(" ") ? "" : "\n"
            feedbackDraft += "\(separator)\(prefix)"
        }
        isFeedbackComposerVisible = true
        composerFocusTrigger += 1
    }

    func openFeedbackComposer() {
        isFeedbackComposerVisible = true
        composerFocusTrigger += 1
    }

    func collapseFeedbackComposer() {
        isFeedbackComposerVisible = false
    }
}

final class ApprovalDiffReviewWindow: NSPanel {
    var onToggleSidebar: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        if firstResponder is NSText {
            makeFirstResponder(nil)
            return
        }
        performClose(sender)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
            performClose(nil)
            return true
        }
        if flags == .command, event.charactersIgnoringModifiers == "\\" {
            onToggleSidebar?()
            return true
        }
        if flags.isEmpty, event.keyCode == 53 {
            if firstResponder is NSText {
                makeFirstResponder(nil)
                return true
            }
            performClose(nil)
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

@MainActor
final class ApprovalDiffReviewWindowController: NSObject, NSWindowDelegate {
    static let shared = ApprovalDiffReviewWindowController()

    let session = ApprovalDiffReviewSession()

    nonisolated static let idleTeardownDelayNanoseconds: UInt64 = 20_000_000_000

    private weak var boundStore: PulseStore?
    private weak var hostedStore: PulseStore?
    private var window: ApprovalDiffReviewWindow?
    private var loadTask: Task<Void, Never>?
    private var deferredCollapseTask: Task<Void, Never>?
    private var idleTeardownTask: Task<Void, Never>?
    private var observationGeneration: Int = 0
    private var loadGeneration: Int = 0
    private var sawRequestInPending: Bool = false

    private static var isRunningTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    var isWindowVisible: Bool {
        session.isWindowVisible
    }

    var hasRetainedWindow: Bool {
        window != nil
    }

    var isIdleTeardownScheduled: Bool {
        idleTeardownTask != nil
    }

    var isNativeWindowOnScreen: Bool {
        window?.isVisible ?? false
    }

    var isWindowRestorable: Bool {
        window?.isRestorable ?? false
    }

    func isShowingFlightAnchorDiff(checkpointId: String) -> Bool {
        guard session.isWindowVisible,
              case .flightAnchorRollback(_, _, let activeId, _, _, _) = session.mode else {
            return false
        }
        return activeId == checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private override init() {
        super.init()
    }

    func show(
        request: InteractionRequest,
        target: ApprovalGitDiffTarget,
        store: PulseStore,
        initialSnapshot: ApprovalRepoDiffSnapshot? = nil
    ) {
        show(
            request: request,
            targets: [target],
            store: store,
            initialSnapshot: initialSnapshot
        )
    }

    func show(
        request: InteractionRequest,
        targets: [ApprovalGitDiffTarget],
        store: PulseStore,
        initialSnapshot: ApprovalRepoDiffSnapshot? = nil
    ) {
        cancelIdleTeardown()
        loadTask?.cancel()
        loadTask = nil
        loadGeneration += 1

        let effectiveTargets: [ApprovalGitDiffTarget] = targets.isEmpty
            ? ApprovalGitDiffInspector.extractInspectableGitRepos(
                command: request.command,
                fallbackCwd: request.cwd
            )
            : targets
        let isSameRequest = session.request?.requestId == request.requestId
        boundStore = store
        session.mode = .approval(request: request, targets: effectiveTargets)
        session.request = request
        session.targets = effectiveTargets
        session.originalPathByDisplayPath = [:]
        session.waveTargetRepo = nil
        session.waveExtraRepoRoots = []
        session.isSubmitting = false
        session.isRequestInvalidated = false
        session.isWindowVisible = true

        if !isSameRequest {
            session.feedbackDraft = ""
            session.isFeedbackComposerVisible = false
            session.isCommandExpanded = false
            session.persistDenyRuleChecked = false
            session.collapsedRepoRoots = []
            session.selectedFilePath = initialSnapshot?.files.first?.relativePath
            session.snapshot = initialSnapshot
        } else if let initialSnapshot, session.snapshot == nil {
            session.snapshot = initialSnapshot
            if session.selectedFilePath == nil {
                session.selectedFilePath = initialSnapshot.files.first?.relativePath
            }
        }

        let targetWindow = ensureWindow(store: store)
        startObservingPendingInteractions(store: store, requestId: request.requestId)

        let needsFullLoad: Bool = {
            guard let snap = session.snapshot else { return true }
            if effectiveTargets.count > 1 && snap.repoGroups.count < effectiveTargets.count {
                return true
            }
            if snap.maxLinesPerFileLimit < ApprovalDiffReviewSession.fullLoadMaxLinesPerFile {
                return true
            }
            if snap.hasTruncatedFiles && snap.files.count < ApprovalDiffReviewSession.fullLoadMaxFiles {
                return true
            }
            return false
        }()

        if needsFullLoad {
            reloadSnapshot()
        }

        presentWindowIfAllowed(targetWindow, store: store)
    }

    func showWaveDiff(
        title: String,
        agentType: String,
        workspaceCwd: String,
        changes: [FileChangeSummary],
        silentRisk: SilentRiskReport? = nil,
        initialSelectedPath: String? = nil,
        waveStartedAt: Double? = nil,
        targetRepo: String? = nil,
        extraRepoRoots: [String] = [],
        store: PulseStore,
        onCopyHandoff: (() -> Void)? = nil
    ) {
        cancelIdleTeardown()
        loadTask?.cancel()
        loadTask = nil
        loadGeneration += 1
        observationGeneration += 1
        sawRequestInPending = false

        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedAgent = agentType.trimmingCharacters(in: .whitespacesAndNewlines)
        let preferredAgent = trimmedAgent.isEmpty ? nil : trimmedAgent
        let filteredChanges = changes.filter { !WaveCodeChangesSection.isTemporaryPath($0.path) }

        boundStore = store
        session.mode = .waveReview(
            title: title,
            agentType: agentType,
            workspaceCwd: trimmedCwd,
            changes: filteredChanges,
            silentRisk: silentRisk,
            preferredAgentType: preferredAgent,
            waveStartedAt: waveStartedAt,
            onCopyHandoff: onCopyHandoff
        )
        session.request = nil
        session.targets = []
        session.originalPathByDisplayPath = [:]
        session.waveTargetRepo = targetRepo?.trimmingCharacters(in: .whitespacesAndNewlines)
        session.waveExtraRepoRoots = extraRepoRoots
        session.collapsedRepoRoots = []
        session.feedbackDraft = ""
        session.isFeedbackComposerVisible = false
        session.isCommandExpanded = false
        session.persistDenyRuleChecked = false
        session.isSubmitting = false
        session.isRequestInvalidated = false
        session.isWindowVisible = true

        let resolvedInitialSelection: String? = {
            if let raw = initialSelectedPath?.trimmingCharacters(in: .whitespacesAndNewlines),
               !raw.isEmpty {
                let normTarget = SilentRiskReviewBucketer.normalizePath(raw)
                if let matched = filteredChanges.first(where: {
                    $0.path == raw || SilentRiskReviewBucketer.normalizePath($0.path) == normTarget
                }) {
                    return matched.path
                }
                return raw
            }
            return filteredChanges.first?.path
        }()
        session.selectedFilePath = resolvedInitialSelection
        session.snapshot = nil

        let targetWindow = ensureWindow(store: store)
        reloadSnapshot()
        presentWindowIfAllowed(targetWindow, store: store)
    }

    func showFlightAnchorDiff(
        projectName: String,
        cwd: String,
        checkpointId: String = "",
        anchorTitle: String,
        capturedAt: Double,
        diff: FlightAnchorDiffResult?,
        isLoading: Bool,
        errorMessage: String? = nil,
        store: PulseStore? = nil,
        onRefresh: (() -> Void)? = nil
    ) {
        cancelIdleTeardown()
        loadTask?.cancel()
        loadTask = nil
        loadGeneration += 1
        observationGeneration += 1
        sawRequestInPending = false

        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedCheckpointId = {
            let trimmed = checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
            return diff?.checkpointId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }()
        let wasAlreadyShowingSamePreview = session.isWindowVisible
            && {
                if case .flightAnchorRollback(_, _, let existingId, _, _, _) = session.mode {
                    return !existingId.isEmpty && existingId == resolvedCheckpointId
                }
                return false
            }()

        if let store {
            boundStore = store
        }
        let targetStore = store ?? boundStore

        session.mode = .flightAnchorRollback(
            projectName: projectName,
            cwd: trimmedCwd,
            checkpointId: resolvedCheckpointId,
            anchorTitle: anchorTitle,
            capturedAt: capturedAt,
            onRefresh: onRefresh
        )
        session.request = nil
        session.targets = []
        session.originalPathByDisplayPath = [:]
        session.waveTargetRepo = nil
        session.waveExtraRepoRoots = []
        session.collapsedRepoRoots = []
        session.feedbackDraft = ""
        session.isFeedbackComposerVisible = false
        session.isCommandExpanded = false
        session.persistDenyRuleChecked = false
        session.isSubmitting = false
        session.isRequestInvalidated = false
        session.isWindowVisible = true
        session.isLoading = isLoading

        let trimmedError = errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines)
        if diff != nil || (trimmedError?.isEmpty == false) || !isLoading {
            let snapshot = Self.makeFlightAnchorSnapshot(
                diff: diff,
                projectName: projectName,
                cwd: trimmedCwd,
                anchorTitle: anchorTitle,
                capturedAt: capturedAt,
                errorMessage: errorMessage
            )
            session.snapshot = snapshot
            if let currentSelected = session.selectedFilePath,
               snapshot.files.contains(where: { $0.relativePath == currentSelected }) {
                session.selectedFilePath = currentSelected
            } else {
                session.selectedFilePath = snapshot.files.first?.relativePath
            }
        } else {
            session.snapshot = nil
            session.selectedFilePath = nil
        }

        if let targetStore {
            let targetWindow = ensureWindow(store: targetStore)
            if !wasAlreadyShowingSamePreview {
                presentWindowIfAllowed(targetWindow, store: targetStore)
            }
        }
    }

    static func makeFlightAnchorSnapshot(
        diff: FlightAnchorDiffResult?,
        projectName: String,
        cwd: String,
        anchorTitle: String,
        capturedAt: Double,
        errorMessage: String? = nil
    ) -> ApprovalRepoDiffSnapshot {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedRepoDisplayName: String = {
            if !trimmedProject.isEmpty, trimmedProject.lowercased() != "workdir" {
                return trimmedProject
            }
            return meaningfulRepoDisplayName(from: trimmedCwd)
        }()
        let trimmedAnchorTitle = anchorTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedAnchorTitle = trimmedAnchorTitle.isEmpty ? "指定锚点" : trimmedAnchorTitle
        let shortTime = WaveFlightRecorderPresentation.formatShortTime(capturedAt)
        let scopeLabel = (capturedAt > 0 && shortTime != "--:--")
            ? "回退预览 · \(resolvedAnchorTitle) (\(shortTime))"
            : "回退预览 · \(resolvedAnchorTitle)"

        let trimmedError = errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines)
        let diffError = diff?.error?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedError = (trimmedError?.isEmpty == false ? trimmedError : nil)
            ?? (diffError?.isEmpty == false ? diffError : nil)

        guard let diff else {
            return ApprovalRepoDiffSnapshot(
                repoPath: trimmedCwd,
                repoDisplayName: resolvedRepoDisplayName,
                scopeLabel: scopeLabel,
                commitSummary: nil,
                files: [],
                emptyReason: resolvedError ?? "暂未获取到该时间点的改动差异",
                totalFileCount: 0,
                maxLinesPerFileLimit: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
            )
        }

        if !diff.ok, let resolvedError {
            return ApprovalRepoDiffSnapshot(
                repoPath: trimmedCwd,
                repoDisplayName: resolvedRepoDisplayName,
                scopeLabel: scopeLabel,
                commitSummary: nil,
                files: [],
                emptyReason: resolvedError,
                totalFileCount: 0,
                maxLinesPerFileLimit: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
            )
        }

        let items: [ApprovalChangedFileItem] = diff.files.map { file in
            let normalizedKind = file.changeKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let statusCode: String = switch normalizedKind {
            case "added", "add", "new", "created": "A"
            case "untracked": "??"
            case "deleted", "delete", "removed", "remove": "D"
            case "renamed", "rename": "R"
            default: "M"
            }
            let rawPatch = file.patchPreview?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let parsed = rawPatch.isEmpty
                ? FileDiffPreview(
                    relativePath: file.path,
                    lines: [],
                    addedCount: max(0, file.additions),
                    removedCount: max(0, file.deletions),
                    isTruncated: false,
                    isUntracked: statusCode == "??",
                    emptyReason: (file.additions > 0 || file.deletions > 0)
                        ? "该文件未提供行内补丁预览，可点击右上角在编辑器打开"
                        : "该文件回退前后无文本内容差异"
                )
                : GitDiffParser.parse(
                    rawPatch,
                    relativePath: file.path,
                    maxLines: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
                )
            return ApprovalChangedFileItem(
                relativePath: file.path,
                statusCode: statusCode,
                addedCount: max(0, max(file.additions, parsed.addedCount)),
                removedCount: max(0, max(file.deletions, parsed.removedCount)),
                preview: parsed
            )
        }

        let emptyReason: String? = {
            guard items.isEmpty else { return nil }
            if let resolvedError { return resolvedError }
            let summary = diff.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            if !summary.isEmpty { return summary }
            return "当前工作区与「\(resolvedAnchorTitle)」状态一致，回退不会改动任何文件"
        }()

        return ApprovalRepoDiffSnapshot(
            repoPath: trimmedCwd,
            repoDisplayName: resolvedRepoDisplayName,
            scopeLabel: scopeLabel,
            commitSummary: nil,
            files: items,
            emptyReason: emptyReason,
            totalFileCount: max(items.count, diff.totalChangedFiles),
            maxLinesPerFileLimit: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
        )
    }

    private func presentWindowIfAllowed(_ targetWindow: ApprovalDiffReviewWindow, store: PulseStore) {
        cancelIdleTeardown()
        deferredCollapseTask?.cancel()
        deferredCollapseTask = nil

        if Self.isRunningTests {
            // 单元测试环境保持同步确定性语义（钉住常驻时尊重用户意图，不强行收起）。
            if !store.isPinned {
                store.setExpanded(false)
            }
            return
        }

        // 全屏 Space 兼容：确保复用窗口也持有浮动非激活面板属性，
        // 若此前滞留在其他 Space，先 orderOut 以便 .moveToActiveSpace 将其迁回当前 Space。
        targetWindow.collectionBehavior = Self.panelCollectionBehavior
        targetWindow.level = Self.panelLevel
        targetWindow.hidesOnDeactivate = false
        if targetWindow.isVisible && !targetWindow.isOnActiveSpace {
            targetWindow.orderOut(nil)
        }

        // 上屏前在禁用隐式动画的 CATransaction 中完成定位与首帧布局，
        // 再交错 110ms 触发灵动岛弹簧收起，避免窗口激活/后备缓冲创建与灵动岛弹簧同帧抢占主线程掉帧。
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        centerWindowOnActiveScreen(targetWindow, store: store)
        targetWindow.contentView?.needsLayout = true
        targetWindow.contentView?.layoutSubtreeIfNeeded()
        targetWindow.displayIfNeeded()
        CATransaction.commit()

        targetWindow.orderFrontRegardless()
        targetWindow.makeKey()

        if !store.isPinned && store.isExpanded {
            deferredCollapseTask = Task { @MainActor [weak self, weak store] in
                try? await Task.sleep(nanoseconds: 110_000_000)
                guard !Task.isCancelled, let self, let store else { return }
                self.deferredCollapseTask = nil
                if !store.isPinned && store.isExpanded {
                    store.setExpanded(false)
                }
            }
        }
    }

    /// 若灵动岛此刻正处于收起/展开弹簧动画途中，短暂让出最多 240ms 待弹簧落稳后再提交重型 Diff 列表渲染，避免动画中段掉帧。
    private func waitForNotchExpansionSettledIfNeeded() async {
        guard !Self.isRunningTests else { return }
        var waitedSteps = 0
        while !Task.isCancelled, boundStore?.isAnimatingExpansion == true, waitedSteps < 15 {
            try? await Task.sleep(nanoseconds: 16_000_000)
            waitedSteps += 1
        }
    }

    func reloadSnapshot() {
        switch session.mode {
        case .approval(let request, let targets):
            loadApprovalSnapshot(requestId: request.requestId, targets: targets)
        case .waveReview(_, _, let workspaceCwd, let changes, _, _, let waveStartedAt, _):
            loadWaveDiffSnapshot(
                workspaceCwd: workspaceCwd,
                changes: changes,
                waveStartedAt: waveStartedAt,
                targetRepo: session.waveTargetRepo,
                extraRepoRoots: session.waveExtraRepoRoots
            )
        case .flightAnchorRollback(_, _, _, _, _, let onRefresh):
            onRefresh?()
        case nil:
            if !session.targets.isEmpty, let requestId = session.request?.requestId {
                loadApprovalSnapshot(requestId: requestId, targets: session.targets)
            }
        }
    }

    private func loadApprovalSnapshot(requestId capturedRequestId: String, targets: [ApprovalGitDiffTarget]) {
        loadTask?.cancel()
        loadGeneration += 1
        let capturedGeneration = loadGeneration
        session.isLoading = true

        let backendPrePushMutation = session.request?.prePushInlineMutation

        loadTask = Task { @MainActor [weak self] in
            let snapshot = await ApprovalGitDiffInspector.loadMultiRepoChanges(
                targets: targets,
                maxFiles: ApprovalDiffReviewSession.fullLoadMaxFiles,
                maxLinesPerFile: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile,
                backendPrePushMutation: backendPrePushMutation
            )
            guard !Task.isCancelled,
                  let self,
                  self.loadGeneration == capturedGeneration,
                  self.session.request?.requestId == capturedRequestId else {
                return
            }
            await self.waitForNotchExpansionSettledIfNeeded()
            guard !Task.isCancelled,
                  self.loadGeneration == capturedGeneration,
                  self.session.request?.requestId == capturedRequestId else {
                return
            }
            var originalPathMap: [String: String] = [:]
            for item in snapshot.files {
                if let root = item.repoRoot, let rel = item.repoRelativePath, !root.isEmpty, !rel.isEmpty {
                    originalPathMap[item.relativePath] = URL(fileURLWithPath: root, isDirectory: true)
                        .appendingPathComponent(rel)
                        .standardizedFileURL
                        .path
                }
            }
            self.session.originalPathByDisplayPath = originalPathMap
            self.session.snapshot = snapshot
            if let current = self.session.selectedFilePath,
               snapshot.files.contains(where: { $0.relativePath == current }) {
                self.session.selectedFilePath = current
            } else {
                self.session.selectedFilePath = snapshot.files.first?.relativePath
            }
            self.session.isLoading = false
        }
    }

    private func loadWaveDiffSnapshot(
        workspaceCwd: String,
        changes: [FileChangeSummary],
        waveStartedAt: Double? = nil,
        targetRepo: String? = nil,
        extraRepoRoots: [String] = []
    ) {
        loadTask?.cancel()
        loadGeneration += 1
        let capturedGeneration = loadGeneration
        let requestedInitialPath = session.selectedFilePath
        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let repoDisplayName = Self.meaningfulRepoDisplayName(from: trimmedCwd)
        let filteredChanges = changes.filter { !WaveCodeChangesSection.isTemporaryPath($0.path) }

        guard !trimmedCwd.isEmpty, (!filteredChanges.isEmpty || waveStartedAt != nil || !extraRepoRoots.isEmpty) else {
            session.originalPathByDisplayPath = [:]
            session.selectedFilePath = nil
            session.snapshot = ApprovalRepoDiffSnapshot(
                repoPath: trimmedCwd,
                repoDisplayName: repoDisplayName,
                scopeLabel: "本轮代码改动",
                commitSummary: nil,
                files: [],
                emptyReason: "本轮暂无可预览的文件改动",
                totalFileCount: 0,
                maxLinesPerFileLimit: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
            )
            session.isLoading = false
            return
        }

        let cappedChanges = Array(filteredChanges.prefix(ApprovalDiffReviewSession.fullLoadMaxFiles))
        let totalCount = filteredChanges.count
        let maxLinesPerFileLimit = ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
        let maxFilesLimit = ApprovalDiffReviewSession.fullLoadMaxFiles
        session.isLoading = true

        struct LoadedWaveEntry: Sendable {
            let index: Int
            let originalPath: String
            let physicalPath: String
            let physicalKey: String
            let repoRoot: String?
            let repoRelativePath: String
            let isReadOnlyPreview: Bool
            let item: ApprovalChangedFileItem
        }

        loadTask = Task { @MainActor [weak self] in
            let loadedEntries: [LoadedWaveEntry]
            if cappedChanges.isEmpty {
                loadedEntries = []
            } else {
                loadedEntries = await withTaskGroup(of: LoadedWaveEntry.self) { group in
                    for (index, change) in cappedChanges.enumerated() {
                        group.addTask {
                            let preview = await FileDiffReader.loadDiff(
                                cwd: trimmedCwd,
                                filePath: change.path,
                                maxLines: maxLinesPerFileLimit,
                                committedAfterEpochMs: waveStartedAt
                            )
                            let resolvedPath = preview.relativePath.isEmpty ? change.path : preview.relativePath
                            let firstMetaText = preview.lines.first?.kind == .meta ? (preview.lines.first?.text ?? "") : ""
                            let isReadOnlyPreview = !preview.isUntracked
                                && preview.addedCount == 0
                                && preview.removedCount == 0
                                && firstMetaText.contains("只读内容预览")
                            let isCommittedPreview = firstMetaText.contains("已提交改动")
                                || firstMetaText.contains("次提交")
                            let addedCount = isReadOnlyPreview ? max(0, change.addedLines) : preview.addedCount
                            let removedCount = isReadOnlyPreview ? max(0, change.removedLines) : preview.removedCount
                            let statusCode = isReadOnlyPreview ? "P" : (preview.isUntracked ? "??" : "M")

                            let inspectable = FileDiffReader.resolveInspectableFileURL(
                                cwd: trimmedCwd,
                                filePath: change.path
                            )
                            let physicalPath: String = {
                                if let url = inspectable?.url {
                                    let canon = FileDiffReader.canonicalizePath(url.path)
                                    return canon.isEmpty ? url.path : canon
                                }
                                let fallback = FileDiffReader.canonicalizePath(change.path)
                                return fallback.isEmpty ? change.path : fallback
                            }()
                            let physicalKey = FileDiffReader.canonicalizePath(physicalPath)
                            let rawRepoRoot = inspectable.flatMap { FileDiffReader.nearestGitAncestorDir(for: $0.url.path) }
                            let repoRoot = rawRepoRoot.map {
                                let canon = FileDiffReader.canonicalizePath($0)
                                return canon.isEmpty ? $0 : canon
                            }
                            let repoRelativePath: String = {
                                if let repoRoot, !physicalKey.isEmpty, physicalKey.hasPrefix(repoRoot + "/") {
                                    return String(physicalKey.dropFirst(repoRoot.count + 1))
                                }
                                return resolvedPath
                            }()
                            let repoName = repoRoot.map { Self.meaningfulRepoDisplayName(from: $0) }
                            let item = ApprovalChangedFileItem(
                                relativePath: resolvedPath,
                                statusCode: statusCode,
                                addedCount: addedCount,
                                removedCount: removedCount,
                                preview: preview,
                                repoRoot: repoRoot,
                                repoDisplayName: repoName,
                                repoRelativePath: repoRelativePath,
                                isCommitted: isReadOnlyPreview ? nil : isCommittedPreview
                            )
                            return LoadedWaveEntry(
                                index: index,
                                originalPath: change.path,
                                physicalPath: physicalPath,
                                physicalKey: physicalKey.isEmpty ? resolvedPath : physicalKey,
                                repoRoot: repoRoot,
                                repoRelativePath: repoRelativePath,
                                isReadOnlyPreview: isReadOnlyPreview,
                                item: item
                            )
                        }
                    }

                    var collected: [LoadedWaveEntry] = []
                    collected.reserveCapacity(cappedChanges.count)
                    for await entry in group {
                        collected.append(entry)
                    }
                    return collected.sorted { $0.index < $1.index }
                }
            }

            guard !Task.isCancelled,
                  let self,
                  self.loadGeneration == capturedGeneration else {
                return
            }

            let activeEntries = loadedEntries.filter { !$0.item.preview.lines.isEmpty }
            let cwdHasGit = FileDiffReader.hasGitAncestor(for: trimmedCwd)
            let shouldRunFallback = activeEntries.isEmpty
                || !extraRepoRoots.isEmpty
                || waveStartedAt != nil
                || !cwdHasGit
                || activeEntries.contains(where: \.isReadOnlyPreview)

            let fallback: FileDiffReader.WaveRepoDiffFallbackResult?
            if shouldRunFallback {
                let hintFilePaths: [String] = loadedEntries.map { entry in
                    entry.physicalPath.hasPrefix("/") ? entry.physicalPath : entry.originalPath
                }
                fallback = await FileDiffReader.loadWaveRepoDiffFallback(
                    workspaceCwd: trimmedCwd,
                    targetRepo: targetRepo,
                    extraRepoRoots: extraRepoRoots,
                    hintFilePaths: hintFilePaths,
                    committedAfterEpochMs: waveStartedAt,
                    maxFiles: maxFilesLimit,
                    maxLinesPerFile: maxLinesPerFileLimit
                )
            } else {
                fallback = nil
            }

            guard !Task.isCancelled,
                  self.loadGeneration == capturedGeneration else {
                return
            }

            // 合并 Step 1 与 fallback 文件列表：按规范化物理绝对路径去重，优先保留真实 Git diff。
            struct MergedWaveRecord {
                let physicalKey: String
                let physicalPath: String
                let originalPath: String
                let repoRoot: String?
                let repoRelativePath: String
                let isReadOnlyPreview: Bool
                let fromFallback: Bool
                let item: ApprovalChangedFileItem

                var hasRealGitDiff: Bool {
                    !isReadOnlyPreview && !item.preview.lines.isEmpty
                }
            }

            var mergedOrder: [String] = []
            var mergedByKey: [String: MergedWaveRecord] = [:]
            var fallbackGroupByRoot: [String: ApprovalRepoDiffGroup] = [:]
            var fallbackRootOrder: [String] = []

            if let fallback {
                for group in fallback.repoGroups {
                    let canonRoot = FileDiffReader.canonicalizePath(group.repoRoot)
                    let key = canonRoot.isEmpty ? group.repoRoot : canonRoot
                    fallbackGroupByRoot[key] = group
                    fallbackRootOrder.append(key)
                }
                for item in fallback.files {
                    let mappedFull = fallback.fullPathsByDisplayPath[item.relativePath]
                        ?? item.repoRoot.flatMap { root in
                            item.repoRelativePath.map {
                                URL(fileURLWithPath: root, isDirectory: true)
                                    .appendingPathComponent($0)
                                    .standardizedFileURL
                                    .path
                            }
                        }
                        ?? item.relativePath
                    let physKey = FileDiffReader.canonicalizePath(mappedFull)
                    let finalKey = physKey.isEmpty ? item.relativePath : physKey
                    let rawRoot = item.repoRoot ?? fallback.repoRoot
                    let canonRoot = FileDiffReader.canonicalizePath(rawRoot)
                    let finalRoot = canonRoot.isEmpty ? rawRoot : canonRoot
                    let repoRel = item.repoRelativePath ?? item.relativePath
                    if mergedByKey[finalKey] == nil {
                        mergedOrder.append(finalKey)
                    }
                    mergedByKey[finalKey] = MergedWaveRecord(
                        physicalKey: finalKey,
                        physicalPath: mappedFull,
                        originalPath: mappedFull,
                        repoRoot: finalRoot,
                        repoRelativePath: repoRel,
                        isReadOnlyPreview: false,
                        fromFallback: true,
                        item: item
                    )
                }
            }

            for entry in activeEntries {
                let candidate = MergedWaveRecord(
                    physicalKey: entry.physicalKey,
                    physicalPath: entry.physicalPath,
                    originalPath: entry.originalPath,
                    repoRoot: entry.repoRoot,
                    repoRelativePath: entry.repoRelativePath,
                    isReadOnlyPreview: entry.isReadOnlyPreview,
                    fromFallback: false,
                    item: entry.item
                )
                if let existing = mergedByKey[entry.physicalKey] {
                    let existingHasCommittedMeta = existing.item.preview.lines.first?.kind == .meta
                        && existing.item.preview.lines.first?.text.contains("已提交改动") == true
                    let candidateHasCommittedMeta = candidate.item.preview.lines.first?.kind == .meta
                        && candidate.item.preview.lines.first?.text.contains("已提交改动") == true
                    let replaceWithCandidate: Bool
                    if !existing.hasRealGitDiff && candidate.hasRealGitDiff {
                        replaceWithCandidate = true
                    } else if existing.hasRealGitDiff && candidate.hasRealGitDiff {
                        let existingHasDelta = existing.item.addedCount > 0 || existing.item.removedCount > 0
                        let candidateHasDelta = candidate.item.addedCount > 0 || candidate.item.removedCount > 0
                        if !existingHasDelta && candidateHasDelta {
                            replaceWithCandidate = true
                        } else if !existingHasCommittedMeta && candidateHasCommittedMeta {
                            // 优先保留单文件提交回溯生成的「已提交改动 · <hash> <subject>」友好 meta 头，
                            // 同时继承 fallback 的仓元数据（repoRoot / isCommitted）。
                            replaceWithCandidate = true
                        } else if existing.fromFallback {
                            // 同一文件都有真实 Git diff 时，优先保留 fallback（-U3 完整提交上下文与仓元数据）。
                            replaceWithCandidate = false
                        } else {
                            replaceWithCandidate = candidate.item.preview.lines.count > existing.item.preview.lines.count
                        }
                    } else {
                        replaceWithCandidate = false
                    }
                    if replaceWithCandidate {
                        let mergedItem = ApprovalChangedFileItem(
                            relativePath: candidate.item.relativePath,
                            statusCode: candidate.item.statusCode,
                            addedCount: candidate.item.addedCount,
                            removedCount: candidate.item.removedCount,
                            preview: candidate.item.preview,
                            repoRoot: candidate.item.repoRoot ?? existing.item.repoRoot,
                            repoDisplayName: candidate.item.repoDisplayName ?? existing.item.repoDisplayName,
                            repoRelativePath: candidate.item.repoRelativePath ?? existing.item.repoRelativePath,
                            isCommitted: candidate.item.isCommitted ?? existing.item.isCommitted
                        )
                        mergedByKey[entry.physicalKey] = MergedWaveRecord(
                            physicalKey: candidate.physicalKey,
                            physicalPath: candidate.physicalPath,
                            originalPath: candidate.originalPath,
                            repoRoot: candidate.repoRoot ?? existing.repoRoot,
                            repoRelativePath: candidate.repoRelativePath.isEmpty ? existing.repoRelativePath : candidate.repoRelativePath,
                            isReadOnlyPreview: candidate.isReadOnlyPreview,
                            fromFallback: existing.fromFallback,
                            item: mergedItem
                        )
                    }
                } else {
                    mergedOrder.append(entry.physicalKey)
                    mergedByKey[entry.physicalKey] = candidate
                }
            }

            let mergedRecords = mergedOrder.compactMap { mergedByKey[$0] }
            await self.waitForNotchExpansionSettledIfNeeded()
            guard !Task.isCancelled,
                  self.loadGeneration == capturedGeneration else {
                return
            }

            guard !mergedRecords.isEmpty else {
                self.session.originalPathByDisplayPath = [:]
                let emptyReason = Self.resolveWaveEmptyReason(
                    filteredChangeCount: filteredChanges.count,
                    previewEmptyReasons: loadedEntries.compactMap { $0.item.preview.emptyReason }
                )
                self.session.snapshot = ApprovalRepoDiffSnapshot(
                    repoPath: trimmedCwd,
                    repoDisplayName: repoDisplayName,
                    scopeLabel: "本轮代码改动",
                    commitSummary: nil,
                    files: [],
                    emptyReason: emptyReason,
                    totalFileCount: 0,
                    maxLinesPerFileLimit: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
                )
                self.session.selectedFilePath = nil
                self.session.isLoading = false
                return
            }

            let nonGitGroupKey = "__non_git_preview__"
            var groupOrder: [String] = []
            var seenGroupKeys: Set<String> = []
            for key in fallbackRootOrder where mergedRecords.contains(where: { $0.repoRoot == key }) {
                if seenGroupKeys.insert(key).inserted {
                    groupOrder.append(key)
                }
            }
            for rec in mergedRecords {
                let gKey = rec.repoRoot ?? nonGitGroupKey
                if seenGroupKeys.insert(gKey).inserted {
                    groupOrder.append(gKey)
                }
            }

            let realRepoRoots = groupOrder.filter { $0 != nonGitGroupKey }
            let disambiguatedNames = ApprovalGitDiffInspector.disambiguateRepoDisplayNames(for: realRepoRoots)
            let isMultiRepo = groupOrder.count > 1

            var finalFiles: [ApprovalChangedFileItem] = []
            finalFiles.reserveCapacity(mergedRecords.count)
            var originalPathMap: [String: String] = [:]
            var usedDisplayPaths: Set<String> = []

            for rec in mergedRecords {
                let groupDisplayName: String
                if let root = rec.repoRoot {
                    groupDisplayName = disambiguatedNames[root]
                        ?? fallbackGroupByRoot[root]?.repoDisplayName
                        ?? Self.meaningfulRepoDisplayName(from: root)
                } else {
                    groupDisplayName = repoDisplayName.isEmpty ? "工作区文件" : repoDisplayName
                }

                var candidateDisplayPath: String
                if isMultiRepo {
                    if rec.repoRoot != nil {
                        candidateDisplayPath = "\(groupDisplayName)/\(rec.repoRelativePath)"
                    } else {
                        candidateDisplayPath = rec.repoRelativePath.hasPrefix("\(groupDisplayName)/")
                            ? rec.repoRelativePath
                            : "\(groupDisplayName)/\(rec.repoRelativePath)"
                    }
                } else {
                    candidateDisplayPath = rec.item.relativePath
                }

                if usedDisplayPaths.contains(candidateDisplayPath) {
                    candidateDisplayPath = "\(groupDisplayName)/\(rec.repoRelativePath)"
                }
                usedDisplayPaths.insert(candidateDisplayPath)

                let adjustedPreview = FileDiffPreview(
                    relativePath: candidateDisplayPath,
                    lines: rec.item.preview.lines,
                    addedCount: rec.item.preview.addedCount,
                    removedCount: rec.item.preview.removedCount,
                    isTruncated: rec.item.preview.isTruncated,
                    isUntracked: rec.item.preview.isUntracked,
                    emptyReason: rec.item.preview.emptyReason
                )
                let finalItem = ApprovalChangedFileItem(
                    relativePath: candidateDisplayPath,
                    statusCode: rec.item.statusCode,
                    addedCount: rec.item.addedCount,
                    removedCount: rec.item.removedCount,
                    preview: adjustedPreview,
                    repoRoot: rec.repoRoot,
                    repoDisplayName: groupDisplayName,
                    repoRelativePath: rec.repoRelativePath,
                    isCommitted: rec.item.isCommitted
                )
                finalFiles.append(finalItem)
                originalPathMap[candidateDisplayPath] = rec.physicalPath.hasPrefix("/")
                    ? rec.physicalPath
                    : rec.originalPath
            }

            let finalRepoGroups: [ApprovalRepoDiffGroup] = groupOrder.map { gKey in
                let groupFiles = finalFiles.filter { ($0.repoRoot ?? nonGitGroupKey) == gKey }
                let added = groupFiles.reduce(0) { $0 + $1.addedCount }
                let deleted = groupFiles.reduce(0) { $0 + $1.removedCount }
                if gKey == nonGitGroupKey {
                    return ApprovalRepoDiffGroup(
                        repoRoot: trimmedCwd,
                        repoDisplayName: repoDisplayName.isEmpty ? "工作区文件" : repoDisplayName,
                        scopeLabel: "只读预览",
                        commitSummary: nil,
                        pushTargetLabel: nil,
                        emptyReason: nil,
                        hiddenNoiseFileCount: 0,
                        prePushWarning: nil,
                        totalFileCount: groupFiles.count,
                        addedLines: added,
                        deletedLines: deleted
                    )
                }
                let fbGroup = fallbackGroupByRoot[gKey]
                let displayName = disambiguatedNames[gKey]
                    ?? fbGroup?.repoDisplayName
                    ?? Self.meaningfulRepoDisplayName(from: gKey)
                let hasCommitted = groupFiles.contains(where: { $0.isCommitted == true })
                let hasUncommitted = groupFiles.contains(where: { $0.isCommitted == false })
                let groupScope: String = {
                    if let fbScope = fbGroup?.scopeLabel, !fbScope.isEmpty {
                        return fbScope
                    }
                    if hasCommitted && !hasUncommitted { return "本轮已提交改动" }
                    if hasCommitted && hasUncommitted { return "已提交与未提交改动" }
                    return "本轮代码改动"
                }()
                return ApprovalRepoDiffGroup(
                    repoRoot: gKey,
                    repoDisplayName: displayName,
                    scopeLabel: groupScope,
                    commitSummary: fbGroup?.commitSummary,
                    pushTargetLabel: fbGroup?.pushTargetLabel,
                    emptyReason: fbGroup?.emptyReason,
                    hiddenNoiseFileCount: fbGroup?.hiddenNoiseFileCount ?? 0,
                    prePushWarning: fbGroup?.prePushWarning,
                    totalFileCount: max(groupFiles.count, fbGroup?.totalFileCount ?? groupFiles.count),
                    addedLines: added,
                    deletedLines: deleted
                )
            }

            let primaryRepoPath = realRepoRoots.first ?? fallback?.repoRoot ?? trimmedCwd
            let primaryDisplayName = isMultiRepo
                ? "\(finalRepoGroups.count) 个仓库"
                : Self.meaningfulRepoDisplayName(from: primaryRepoPath)

            let scopeLabel: String = {
                if isMultiRepo {
                    let anyCommitted = finalFiles.contains(where: { $0.isCommitted == true })
                    let anyDirty = finalFiles.contains(where: { $0.isCommitted == false })
                    if anyCommitted && anyDirty {
                        return "多仓库改动（\(finalRepoGroups.count) 个仓库）"
                    }
                    if anyCommitted {
                        return "本轮多仓库已提交改动"
                    }
                    return "多仓库改动"
                }
                return fallback?.scopeLabel ?? "本轮代码改动"
            }()

            let commitLines: [String] = finalRepoGroups.compactMap { group in
                guard let summary = group.commitSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !summary.isEmpty else {
                    return nil
                }
                return isMultiRepo ? "[\(group.repoDisplayName)] \(summary)" : summary
            }
            let mergedCommitSummary: String? = commitLines.isEmpty ? fallback?.commitSummary : commitLines.joined(separator: "\n")

            let omittedCount = loadedEntries.count - activeEntries.count
            let adjustedTotalFileCount: Int
            if fallback != nil || finalFiles.count > activeEntries.count {
                adjustedTotalFileCount = max(finalFiles.count, totalCount)
            } else if filteredChanges.count > cappedChanges.count {
                adjustedTotalFileCount = max(finalFiles.count, totalCount - omittedCount)
            } else {
                adjustedTotalFileCount = finalFiles.count
            }

            self.session.originalPathByDisplayPath = originalPathMap
            let snapshot = ApprovalRepoDiffSnapshot(
                repoPath: primaryRepoPath,
                repoDisplayName: primaryDisplayName,
                scopeLabel: scopeLabel,
                commitSummary: mergedCommitSummary,
                files: finalFiles,
                emptyReason: nil,
                totalFileCount: adjustedTotalFileCount,
                maxLinesPerFileLimit: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile,
                hiddenNoiseFileCount: finalRepoGroups.reduce(0) { $0 + $1.hiddenNoiseFileCount },
                repoGroups: finalRepoGroups
            )
            self.session.snapshot = snapshot
            self.session.selectedFilePath = Self.resolveSelectedWaveFilePath(
                requestedInitialPath: requestedInitialPath,
                items: finalFiles,
                originalPathByDisplayPath: originalPathMap
            )
            self.session.isLoading = false
        }
    }

    static func resolveWaveEmptyReason(
        filteredChangeCount: Int,
        previewEmptyReasons: [String]
    ) -> String {
        if filteredChangeCount == 0 {
            return "本轮未检测到可展示的 Git 代码差异（改动可能已清理或未修改仓库文件）"
        }
        let nonEmptyReasons = previewEmptyReasons
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !nonEmptyReasons.isEmpty,
           nonEmptyReasons.allSatisfy({ $0.contains("文件不存在或不在 Git 仓库内") }) {
            return "本轮涉及的文件已不存在或不在 Git 仓库内（可能为发完即删的临时文件，无代码差异可看）"
        }
        if let firstSpecific = nonEmptyReasons.first(where: { !$0.contains("无未提交的 Git 差异") }) {
            return firstSpecific
        }
        return "当前工作区无有效代码差异（改动可能已还原）"
    }

    private static func resolveSelectedWaveFilePath(
        requestedInitialPath: String?,
        items: [ApprovalChangedFileItem],
        originalPathByDisplayPath: [String: String]
    ) -> String? {
        guard let requested = requestedInitialPath?.trimmingCharacters(in: .whitespacesAndNewlines),
              !requested.isEmpty else {
            return items.first?.relativePath
        }
        let normRequested = SilentRiskReviewBucketer.normalizePath(requested)
        if let matched = items.first(where: { item in
            let mappedOriginal = originalPathByDisplayPath[item.relativePath]
            return item.relativePath == requested
                || mappedOriginal == requested
                || SilentRiskReviewBucketer.normalizePath(item.relativePath) == normRequested
                || (mappedOriginal.map { SilentRiskReviewBucketer.normalizePath($0) == normRequested } ?? false)
        }) {
            return matched.relativePath
        }
        return items.first?.relativePath
    }

    nonisolated private static func meaningfulRepoDisplayName(from cwd: String) -> String {
        let components = URL(fileURLWithPath: cwd)
            .standardizedFileURL
            .pathComponents
            .filter { $0 != "/" && !$0.isEmpty }
        return components.last(where: { $0.lowercased() != "workdir" }) ?? "仓库"
    }

    func close() {
        releaseTransientPayloadOnClose()
        window?.orderOut(nil)
        scheduleIdleTeardown()
    }

    // MARK: - NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        releaseTransientPayloadOnClose()
        scheduleIdleTeardown()
    }

    private func cancelIdleTeardown() {
        idleTeardownTask?.cancel()
        idleTeardownTask = nil
    }

    func scheduleIdleTeardown(afterNanoseconds delayNs: UInt64 = idleTeardownDelayNanoseconds) {
        idleTeardownTask?.cancel()
        idleTeardownTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: delayNs)
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            self.idleTeardownTask = nil
            self.releaseWindowIfClosed()
        }
    }

    @discardableResult
    func releaseWindowIfClosed() -> Bool {
        guard !session.isWindowVisible else { return false }
        releaseWindowResources()
        return true
    }

    func releaseWindowResourcesNowForTesting() {
        cancelIdleTeardown()
        releaseWindowResources()
    }

    private func releaseWindowResources() {
        if let existing = window {
            existing.delegate = nil
            existing.orderOut(nil)
            existing.contentViewController = nil
            window = nil
        }
        hostedStore = nil
    }

    private func releaseTransientPayloadOnClose() {
        observationGeneration += 1
        loadGeneration += 1
        loadTask?.cancel()
        loadTask = nil
        deferredCollapseTask?.cancel()
        deferredCollapseTask = nil
        session.isLoading = false
        session.isWindowVisible = false
        session.isSubmitting = false
        session.isRequestInvalidated = false
        session.snapshot = nil
        session.request = nil
        session.targets = []
        session.originalPathByDisplayPath = [:]
        session.waveTargetRepo = nil
        session.waveExtraRepoRoots = []
        session.collapsedRepoRoots = []
        session.selectedFilePath = nil
        session.feedbackDraft = ""
        session.isFeedbackComposerVisible = false
        session.isCommandExpanded = false
        session.persistDenyRuleChecked = false
        session.mode = nil
    }

    // MARK: - Decision Submission

    fileprivate func submitProtocolDecision(
        action: InteractionAction,
        reason: String? = nil,
        persistDenyRule: Bool? = nil,
        denyRulePattern: String? = nil
    ) {
        guard let request = session.request,
              let store = boundStore,
              !session.isSubmitting else {
            return
        }
        session.isSubmitting = true
        deferredCollapseTask?.cancel()
        deferredCollapseTask = nil
        if !store.isPinned && store.isExpanded {
            store.setExpanded(false)
        }
        store.respondToInteraction(
            InteractionResponse(
                requestId: request.requestId,
                action: action,
                reason: reason,
                persistDenyRule: persistDenyRule,
                denyRulePattern: denyRulePattern,
                diffFileCount: session.snapshot?.totalFileCount,
                hasPrePushWarning: session.snapshot.map { $0.prePushWarning != nil }
            )
        )
        close()
    }

    fileprivate func submitNativeAxDecision(choice: NativeAxApprovalChoice) {
        guard let request = session.request,
              let store = boundStore,
              !session.isSubmitting else {
            return
        }
        session.isSubmitting = true
        deferredCollapseTask?.cancel()
        deferredCollapseTask = nil
        if !store.isPinned && store.isExpanded {
            store.setExpanded(false)
        }
        store.respondToNativeAxInteraction(requestId: request.requestId, choice: choice)
        close()
    }

    fileprivate func openHostWindowFallback() {
        guard let request = session.request,
              let store = boundStore,
              !session.isSubmitting else {
            return
        }
        session.isSubmitting = true
        if request.requestId.hasPrefix(PulseStore.nativeAxRequestPrefix) {
            store.respondToNativeAxInteraction(requestId: request.requestId, choice: .openPanel)
        } else {
            store.respondToInteraction(
                InteractionResponse(
                    requestId: request.requestId,
                    action: .fallbackNative,
                    diffFileCount: session.snapshot?.totalFileCount,
                    hasPrePushWarning: session.snapshot.map { $0.prePushWarning != nil }
                )
            )
            if !store.isPinned {
                store.setExpanded(false)
            }
            Task { @MainActor in
                await HostWindowNavigator.navigateToSession(
                    agentType: request.agentType,
                    sessionId: request.sessionId,
                    cwd: request.cwd,
                    projectName: request.projectName,
                    terminal: request.terminal
                )
            }
        }
        close()
    }

    // MARK: - Observation & Window Setup

    private func startObservingPendingInteractions(store: PulseStore, requestId: String) {
        observationGeneration += 1
        let generation = observationGeneration
        sawRequestInPending = store.pendingInteractions.contains { $0.requestId == requestId }
        trackPendingInteractions(store: store, requestId: requestId, generation: generation)
    }

    private func trackPendingInteractions(store: PulseStore, requestId: String, generation: Int) {
        guard generation == observationGeneration, session.isWindowVisible else { return }
        let stillPending = withObservationTracking {
            store.pendingInteractions.contains { $0.requestId == requestId }
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.observationGeneration == generation else { return }
                self.trackPendingInteractions(store: store, requestId: requestId, generation: generation)
            }
        }
        if stillPending {
            sawRequestInPending = true
            session.isRequestInvalidated = false
        } else if sawRequestInPending {
            if session.hasSubstantiveFeedbackDraft {
                session.isRequestInvalidated = true
                session.isFeedbackComposerVisible = true
            } else {
                close()
            }
        }
    }

    private func ensureWindow(store: PulseStore) -> ApprovalDiffReviewWindow {
        if let existing = window {
            existing.onToggleSidebar = { [weak self] in
                self?.session.toggleSidebar()
            }
            // 同一个 PulseStore 复用既有 SwiftUI 宿主视图，避免每次点击「审阅 Diff」重建整棵 NSHostingView 视图树引发卡顿。
            if hostedStore !== store || !(existing.contentViewController is NSHostingController<ApprovalDiffReviewHostView>) {
                let rootView = ApprovalDiffReviewHostView(
                    controller: self,
                    session: session,
                    store: store
                )
                if let hosting = existing.contentViewController as? NSHostingController<ApprovalDiffReviewHostView> {
                    hosting.rootView = rootView
                } else {
                    existing.contentViewController = NSHostingController(rootView: rootView)
                }
                hostedStore = store
            }
            return existing
        }

        let defaultSize = clampedDefaultSize(store: store)
        let newWindow = ApprovalDiffReviewWindow(
            contentRect: NSRect(origin: .zero, size: defaultSize),
            styleMask: Self.panelStyleMask,
            backing: .buffered,
            defer: false
        )
        newWindow.isFloatingPanel = true
        newWindow.level = Self.panelLevel
        newWindow.hidesOnDeactivate = false
        newWindow.becomesKeyOnlyIfNeeded = false
        newWindow.collectionBehavior = Self.panelCollectionBehavior
        newWindow.minSize = Self.minWindowSize
        newWindow.title = "改动审阅"
        newWindow.appearance = NSAppearance(named: .darkAqua)
        newWindow.titleVisibility = .hidden
        newWindow.titlebarAppearsTransparent = true
        newWindow.animationBehavior = .utilityWindow
        newWindow.isMovableByWindowBackground = false
        newWindow.isReleasedWhenClosed = false
        newWindow.isRestorable = false
        newWindow.backgroundColor = NSColor(
            srgbRed: 0x0E / 255.0,
            green: 0x12 / 255.0,
            blue: 0x19 / 255.0,
            alpha: 1.0
        )
        newWindow.onToggleSidebar = { [weak self] in
            self?.session.toggleSidebar()
        }
        newWindow.delegate = self

        let rootView = ApprovalDiffReviewHostView(
            controller: self,
            session: session,
            store: store
        )
        let hostingController = NSHostingController(rootView: rootView)
        hostingController.title = "改动审阅"
        newWindow.contentViewController = hostingController
        centerWindowOnActiveScreen(newWindow, store: store, preferredSize: defaultSize)

        self.window = newWindow
        self.hostedStore = store
        return newWindow
    }

    private func preferredScreen(store: PulseStore) -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let hovered = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) {
            return hovered
        }
        return NSScreen.main
            ?? NotchGeometry.preferredScreen(mode: store.screenPlacementMode)
            ?? NSScreen.screens.first
    }

    static let panelStyleMask: NSWindow.StyleMask = [
        .titled,
        .closable,
        .miniaturizable,
        .resizable,
        .fullSizeContentView,
        .nonactivatingPanel,
    ]
    static let panelCollectionBehavior: NSWindow.CollectionBehavior = [
        .moveToActiveSpace,
        .fullScreenAuxiliary,
        .ignoresCycle,
    ]
    static let panelLevel: NSWindow.Level = .floating

    static let defaultWindowSize = NSSize(width: 1180, height: 760)
    static let minWindowSize = NSSize(width: 760, height: 480)

    static func clampedDefaultSize(for visibleFrame: NSRect?) -> NSSize {
        guard let visible = visibleFrame else {
            return defaultWindowSize
        }
        let width = min(defaultWindowSize.width, max(minWindowSize.width, visible.width - 64))
        let height = min(defaultWindowSize.height, max(minWindowSize.height, visible.height - 64))
        return NSSize(width: width, height: height)
    }

    private func clampedDefaultSize(store: PulseStore) -> NSSize {
        Self.clampedDefaultSize(for: preferredScreen(store: store)?.visibleFrame)
    }

    private func centerWindowOnActiveScreen(
        _ window: NSWindow,
        store: PulseStore,
        preferredSize: NSSize? = nil
    ) {
        let size = preferredSize ?? window.frame.size
        guard let visible = preferredScreen(store: store)?.visibleFrame else {
            window.center()
            return
        }
        let x = visible.midX - size.width / 2
        let desiredY = visible.midY - size.height / 2
        let clampedY = min(
            max(desiredY, visible.minY + 24),
            max(visible.minY + 24, visible.maxY - size.height - 24)
        )
        window.setFrame(NSRect(x: x, y: clampedY, width: size.width, height: size.height), display: false)
    }
}

// ============================================================================
// SwiftUI Host & View
// ============================================================================

private struct ApprovalDiffReviewHostView: View {
    let controller: ApprovalDiffReviewWindowController
    let session: ApprovalDiffReviewSession
    let store: PulseStore

    var body: some View {
        let resolvedMode: ApprovalDiffReviewMode? = {
            if let mode = session.mode {
                return mode
            }
            if let request = session.request, !session.targets.isEmpty {
                return .approval(request: request, targets: session.targets)
            }
            return nil
        }()

        if let resolvedMode {
            ApprovalDiffReviewView(
                session: session,
                store: store,
                mode: resolvedMode,
                onReload: { controller.reloadSnapshot() },
                onSubmitProtocol: { action, reason, persistDeny, pattern in
                    controller.submitProtocolDecision(
                        action: action,
                        reason: reason,
                        persistDenyRule: persistDeny,
                        denyRulePattern: pattern
                    )
                },
                onSubmitNativeAx: { choice in
                    controller.submitNativeAxDecision(choice: choice)
                },
                onOpenHostFallback: {
                    controller.openHostWindowFallback()
                },
                onClose: {
                    controller.close()
                }
            )
            .preferredColorScheme(.dark)
        } else {
            Color(agentPulseHex: 0x0E1219)
                .frame(minWidth: 700, minHeight: 440)
        }
    }
}

struct ApprovalDiffReviewView: View {
    @Bindable var session: ApprovalDiffReviewSession
    let store: PulseStore
    let mode: ApprovalDiffReviewMode
    let onReload: () -> Void
    let onSubmitProtocol: (InteractionAction, String?, Bool?, String?) -> Void
    let onSubmitNativeAx: (NativeAxApprovalChoice) -> Void
    let onOpenHostFallback: () -> Void
    let onClose: () -> Void

    init(
        session: ApprovalDiffReviewSession,
        store: PulseStore,
        mode: ApprovalDiffReviewMode,
        onReload: @escaping () -> Void,
        onSubmitProtocol: @escaping (InteractionAction, String?, Bool?, String?) -> Void = { _, _, _, _ in },
        onSubmitNativeAx: @escaping (NativeAxApprovalChoice) -> Void = { _ in },
        onOpenHostFallback: @escaping () -> Void = {},
        onClose: @escaping () -> Void = {}
    ) {
        self.session = session
        self.store = store
        self.mode = mode
        self.onReload = onReload
        self.onSubmitProtocol = onSubmitProtocol
        self.onSubmitNativeAx = onSubmitNativeAx
        self.onOpenHostFallback = onOpenHostFallback
        self.onClose = onClose
    }

    init(
        session: ApprovalDiffReviewSession,
        store: PulseStore,
        request: InteractionRequest,
        target: ApprovalGitDiffTarget,
        onReload: @escaping () -> Void,
        onSubmitProtocol: @escaping (InteractionAction, String?, Bool?, String?) -> Void,
        onSubmitNativeAx: @escaping (NativeAxApprovalChoice) -> Void,
        onOpenHostFallback: @escaping () -> Void
    ) {
        self.init(
            session: session,
            store: store,
            mode: .approval(request: request, target: target),
            onReload: onReload,
            onSubmitProtocol: onSubmitProtocol,
            onSubmitNativeAx: onSubmitNativeAx,
            onOpenHostFallback: onOpenHostFallback,
            onClose: {}
        )
    }

    @FocusState private var isFeedbackFocused: Bool
    @State private var didCopyHandoff: Bool = false
    @State private var didCopyCommand: Bool = false
    @State private var didCopyFeedbackDraft: Bool = false
    @State private var copyFeedbackResetTask: Task<Void, Never>?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let windowBackground = Color(agentPulseHex: 0x0E1219)
    private static let headerBackground = Color(agentPulseHex: 0x131822)
    private static let sidebarBackground = VigilSettingsTheme.sidebarBackground
    private static let subheaderBackground = Color(agentPulseHex: 0x11151E)
    private static let diffBackground = Color(agentPulseHex: 0x0E1219)
    private static let quickChips: [String] = [
        "先别推送，按我的意见改完再提交",
        "去掉多余改动，只保留本次需求代码",
    ]

    private var approvalRequest: InteractionRequest? {
        if case .approval(let request, _) = mode {
            return request
        }
        return nil
    }

    private var approvalTargets: [ApprovalGitDiffTarget] {
        if case .approval(_, let targets) = mode {
            return targets
        }
        return []
    }

    private var approvalTarget: ApprovalGitDiffTarget? {
        approvalTargets.first
    }

    private var isApprovalMode: Bool {
        approvalRequest != nil
    }

    private var isFlightAnchorRollbackMode: Bool {
        if case .flightAnchorRollback = mode {
            return true
        }
        return false
    }

    private var activeAgentType: String {
        switch mode {
        case .approval(let request, _):
            return request.agentType
        case .waveReview(_, let agentType, _, _, _, let preferredAgentType, _, _):
            let trimmed = agentType.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
            return preferredAgentType ?? "pi"
        case .flightAnchorRollback:
            return "pi"
        }
    }

    private var resolvedPreferredAgentType: String? {
        switch mode {
        case .approval(let request, _):
            return request.agentType
        case .waveReview(_, let agentType, _, _, _, let preferredAgentType, _, _):
            if let preferred = preferredAgentType?.trimmingCharacters(in: .whitespacesAndNewlines), !preferred.isEmpty {
                return preferred
            }
            let trimmed = agentType.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        case .flightAnchorRollback:
            return nil
        }
    }

    private var waveSilentRisk: SilentRiskReport? {
        if case .waveReview(_, _, _, _, let silentRisk, _, _, _) = mode {
            return silentRisk
        }
        return nil
    }

    private var waveOnCopyHandoff: (() -> Void)? {
        if case .waveReview(_, _, _, _, _, _, _, let onCopyHandoff) = mode {
            return onCopyHandoff
        }
        return nil
    }

    private var pipeline: InteractionRequest.ResolvedApprovalPipeline? {
        approvalRequest?.resolvedPipeline
    }

    private var isOpenHostOnlyMode: Bool {
        pipeline?.mode == .openHostOnly
    }

    private var isNativeAxRequestId: Bool {
        approvalRequest?.requestId.hasPrefix(PulseStore.nativeAxRequestPrefix) == true
    }

    private var isAxDrivenTransport: Bool {
        pipeline?.transport == .axMirror || pipeline?.transport == .backgroundHint || isNativeAxRequestId
    }

    private var supportsAlwaysAllowHook: Bool {
        guard let request = approvalRequest else { return false }
        return InteractionPromptCard.supportsSessionAlwaysAllow(agentType: request.agentType)
    }

    private var effectiveBrief: ApprovalDecisionBrief? {
        guard let request = approvalRequest else { return nil }
        let hasCheckpoint = store.hasActiveWaveCheckpoint(forCwd: request.cwd)
        if let brief = request.brief {
            return brief.upgradedForActiveWaveCheckpoint(hasCheckpoint)
        }
        return LocalApprovalBriefAnalyzer.analyze(
            command: request.command,
            toolName: request.toolName,
            reason: request.reason,
            cwd: request.cwd,
            hasActiveWaveCheckpoint: hasCheckpoint
        )
    }

    private var sanitizedProjectTitle: String {
        if let snapshot = session.snapshot, snapshot.isMultiRepo {
            return "\(snapshot.repoGroups.count) 个仓库"
        }
        if isApprovalMode && approvalTargets.count > 1 {
            return "\(approvalTargets.count) 个仓库"
        }
        switch mode {
        case .approval(let request, let targets):
            return ApprovalProjectNameSanitizer.resolve(
                request: request,
                store: store,
                repoDisplayName: targets.first?.repoDisplayName
            )
        case .waveReview(let title, _, let workspaceCwd, _, _, _, _, _):
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
            let fallbackTail = workspaceCwd
                .split(separator: "/")
                .map(String.init)
                .last { $0.lowercased() != "workdir" && !$0.isEmpty }
            return fallbackTail ?? "本轮代码改动"
        case .flightAnchorRollback(let projectName, let cwd, _, _, _, _):
            let trimmed = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, trimmed.lowercased() != "workdir" {
                return trimmed
            }
            let fallbackTail = cwd
                .split(separator: "/")
                .map(String.init)
                .last { $0.lowercased() != "workdir" && !$0.isEmpty }
            return fallbackTail ?? "回退预览"
        }
    }

    private var multiRepoHeaderTooltip: String? {
        if let snapshot = session.snapshot, snapshot.isMultiRepo {
            var lines: [String] = []
            if case .waveReview(let title, _, _, _, _, _, _, _) = mode {
                let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    lines.append(trimmed)
                }
            }
            for group in snapshot.repoGroups {
                lines.append("\(group.repoDisplayName) — \(group.repoRoot)")
            }
            return lines.joined(separator: "\n")
        }
        if isApprovalMode && approvalTargets.count > 1 {
            return approvalTargets
                .map { "\($0.repoDisplayName) — \($0.repoPath)" }
                .joined(separator: "\n")
        }
        return nil
    }

    private var scopeTitle: String {
        if let label = session.snapshot?.scopeLabel, !label.isEmpty {
            return label
        }
        switch mode {
        case .approval(_, let targets):
            if targets.count > 1 {
                let allPush = targets.allSatisfy { $0.includesPush && !$0.includesWorkingTreeAction }
                return allPush ? "多仓待推送" : "多仓改动"
            }
            return targets.first?.actionKind == .push ? "即将推送的提交改动" : "本次待提交改动"
        case .waveReview:
            return "本轮代码改动"
        case .flightAnchorRollback(_, _, _, let anchorTitle, _, _):
            return "回退预览 · \(anchorTitle)"
        }
    }

    private var compactScopeTag: String {
        if isFlightAnchorRollbackMode {
            return "回退预览"
        }
        if session.snapshot?.isMultiRepo == true || approvalTargets.count > 1 {
            if scopeTitle.contains("推送") {
                return "待推送"
            }
            if scopeTitle.contains("已提交") && !scopeTitle.contains("改动（") {
                return "已提交"
            }
            return isApprovalMode ? "待提交" : "本轮改动"
        }
        if let target = approvalTarget {
            return target.actionKind == .push ? "待推送" : "待提交"
        }
        if scopeTitle.contains("推送") {
            return "待推送"
        }
        if isApprovalMode {
            return "待提交"
        }
        if scopeTitle.contains("已提交") {
            return "已提交"
        }
        return "本轮改动"
    }

    private var repoRootPath: String {
        if let snapPath = session.snapshot?.repoPath, !snapPath.isEmpty {
            return snapPath
        }
        switch mode {
        case .approval(_, let targets):
            return targets.first?.repoPath ?? ""
        case .waveReview(_, _, let workspaceCwd, _, _, _, _, _):
            return workspaceCwd
        case .flightAnchorRollback(_, let cwd, _, _, _, _):
            return cwd
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            topHeaderBar

            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 1)

            if session.isRequestInvalidated {
                requestInvalidatedBanner

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)
            }

            if case .flightAnchorRollback(_, _, _, let anchorTitle, let capturedAt, _) = mode {
                flightRollbackBannerStrip(anchorTitle: anchorTitle, capturedAt: capturedAt)

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)
            } else if session.isCommandExpanded, hasInspectableCommandDrawer {
                commandInspectorDrawer
                    .transition(.opacity)

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)
            }

            if let prevReason = approvalRequest?.previousFailureReason?.trimmingCharacters(in: .whitespacesAndNewlines),
               !prevReason.isEmpty {
                let prevLabel = approvalRequest?.previousFailureLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
                let resolvedLabel = (prevLabel?.isEmpty == false) ? prevLabel! : "上次执行失败"
                HStack(alignment: .center, spacing: 8) {
                    Image(systemName: "arrow.uturn.backward.circle.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(PulsePalette.coral)

                    Text("\(resolvedLabel)：\(prevReason)")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(PulsePalette.coral.opacity(0.09))
                .help("\(resolvedLabel)：\(prevReason)")

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)
            }

            if let prePushWarning = session.snapshot?.prePushWarning, !prePushWarning.isEmpty {
                prePushWarningBanner(prePushWarning)

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)
            }

            splitReviewContent
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            if isApprovalMode {
                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)

                bottomApprovalBar
            }
        }
        .background(Self.windowBackground)
        .frame(minWidth: 760, minHeight: 480)
        .focusEffectDisabled()
        .onChange(of: session.composerFocusTrigger) { _, _ in
            isFeedbackFocused = true
        }
        .onDisappear {
            copyFeedbackResetTask?.cancel()
            copyFeedbackResetTask = nil
        }
    }

    // MARK: - Top Header Bar

    private var topHeaderBar: some View {
        HStack(alignment: .center, spacing: 8) {
            DiffReviewToolbarIconButton(
                systemImage: "sidebar.left",
                isActive: !session.isSidebarCollapsed,
                tooltip: session.isSidebarCollapsed ? "展开文件列表 (⌘\\)" : "收起文件列表 (⌘\\)"
            ) {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
                    session.toggleSidebar()
                }
            }

            Rectangle()
                .fill(Color.white.opacity(0.10))
                .frame(width: 1, height: 14)

            if isFlightAnchorRollbackMode {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(PulsePalette.amber)
                    .frame(width: 18, height: 18)
            } else {
                AgentLogoView(agentType: activeAgentType, isProcessing: false, size: 18)
            }

            Text(sanitizedProjectTitle)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .truncationMode(.middle)
                .help(multiRepoHeaderTooltip ?? sanitizedProjectTitle)

            scopePill

            if let snapshot = session.snapshot {
                summaryMetricsBadge(snapshot: snapshot)
            } else if session.isLoading {
                HStack(spacing: 5) {
                    ProgressView()
                        .controlSize(.mini)
                    Text("正在读取改动…")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                }
            }

            Spacer(minLength: 8)

            HStack(alignment: .center, spacing: 6) {
                if hasInspectableCommandDrawer {
                    Button {
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
                            session.isCommandExpanded.toggle()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "terminal")
                                .font(.system(size: 10, weight: .medium))
                            Text("命令")
                                .font(NotchTypography.rowSecondaryStrong)
                            Image(systemName: session.isCommandExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 8.5, weight: .semibold))
                        }
                        .foregroundStyle(session.isCommandExpanded ? PulsePalette.primaryText : PulsePalette.secondaryText)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(session.isCommandExpanded ? Color.white.opacity(0.10) : Color.white.opacity(0.055))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(session.isCommandExpanded ? Color.white.opacity(0.18) : Color.white.opacity(0.10), lineWidth: 0.5)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .fixedSize()
                    .help(session.isCommandExpanded ? "收起命令与触发详情" : "展开查看完整待执行命令与触发原因")
                }

                InteractionSecondaryChromeButton(
                    title: "刷新",
                    systemImage: "arrow.clockwise",
                    font: NotchTypography.rowSecondaryStrong,
                    horizontalPadding: 9,
                    verticalPadding: 5,
                    isLoading: session.isLoading,
                    isDisabled: session.isLoading
                ) {
                    onReload()
                }
                .help("重新读取仓库最新改动")

                if !isApprovalMode, let onCopyHandoff = waveOnCopyHandoff {
                    InteractionSecondaryChromeButton(
                        title: didCopyHandoff ? "已复制" : "复制摘要",
                        systemImage: didCopyHandoff ? "checkmark" : "doc.on.doc",
                        font: NotchTypography.rowSecondaryStrong,
                        horizontalPadding: 9,
                        verticalPadding: 5
                    ) {
                        onCopyHandoff()
                        triggerCopyHandoffFeedback()
                    }
                    .help("复制本轮接力摘要到剪贴板，供新会话衔接")
                }

                InteractionSecondaryChromeButton(
                    title: "编辑器",
                    systemImage: "arrow.up.forward.square",
                    font: NotchTypography.rowSecondaryStrong,
                    horizontalPadding: 9,
                    verticalPadding: 5
                ) {
                    openSelectedFileOrRepoInEditor()
                }
                .help("在外部编辑器中打开当前选中文件或仓库根目录")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .background(Self.headerBackground, ignoresSafeAreaEdges: .top)
    }

    private var scopePill: some View {
        let isWarm = isFlightAnchorRollbackMode || approvalTarget?.actionKind == .push || scopeTitle.contains("推送")
        let foreground = isWarm ? PulsePalette.amber.opacity(0.92) : PulsePalette.secondaryText
        let fill = isWarm ? PulsePalette.amber.opacity(0.09) : Color.white.opacity(0.055)
        let border = isWarm ? PulsePalette.amber.opacity(0.24) : Color.white.opacity(0.10)

        return Text(compactScopeTag)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(foreground)
            .lineLimit(1)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2.5)
            .background(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(fill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .stroke(border, lineWidth: 0.5)
            )
            .fixedSize()
            .help(scopeTitle)
    }

    private func summaryMetricsBadge(snapshot: ApprovalRepoDiffSnapshot) -> some View {
        let shownCount = snapshot.files.count
        let fileLabel = snapshot.hasTruncatedFiles
            ? "前 \(shownCount)/\(snapshot.totalFileCount) 文件"
            : "\(shownCount) 文件"
        let hasDelta = session.totalAddedCount > 0 || session.totalRemovedCount > 0

        return HStack(spacing: 5) {
            Text(fileLabel)
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.secondaryText)

            if shownCount > 0 && hasDelta {
                Text("·")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.tertiaryText)

                if session.totalAddedCount > 0 {
                    Text("+\(session.totalAddedCount)")
                        .font(NotchTypography.rowSecondaryMonoStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.emerald)
                }

                if session.totalRemovedCount > 0 {
                    Text("-\(session.totalRemovedCount)")
                        .font(NotchTypography.rowSecondaryMonoStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.coral)
                }
            }
        }
        .fixedSize()
    }

    private func triggerCopyHandoffFeedback() {
        copyFeedbackResetTask?.cancel()
        didCopyHandoff = true
        copyFeedbackResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_400_000_000)
            guard !Task.isCancelled else { return }
            didCopyHandoff = false
        }
    }

    // MARK: - Command & Commit Summary Strip

    private func flightRollbackBannerStrip(anchorTitle: String, capturedAt: Double) -> some View {
        let trimmedAnchorTitle = anchorTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayAnchor = trimmedAnchorTitle.isEmpty ? "指定锚点" : trimmedAnchorTitle
        let shortTime = WaveFlightRecorderPresentation.formatShortTime(capturedAt)
        let timeSuffix = (capturedAt > 0 && shortTime != "--:--") ? " (\(shortTime))" : ""
        let fullRollbackHelp = "以下为回退至「\(displayAnchor)」\(timeSuffix)后将恢复的文件差异（仅预览，尚未执行回退）"
        return HStack(alignment: .center, spacing: 8) {
            Text("回退预览")
                .font(NotchTypography.microBadge)
                .foregroundStyle(PulsePalette.amber)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .fill(PulsePalette.amber.opacity(0.14))
                )
                .fixedSize()

            Text("回退至「\(displayAnchor)」\(timeSuffix)的文件差异 · 仅预览，未执行")
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.bodyText)
                .lineLimit(2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.black.opacity(0.24))
        .help(fullRollbackHelp)
    }

    private var requestInvalidatedBanner: some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: "clock.badge.exclamationmark")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(PulsePalette.amber)

            Text("原审批请求已失效，下方意见已保留，可一键复制")
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.amber.opacity(0.95))
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)

            InteractionSecondaryChromeButton(
                title: didCopyFeedbackDraft ? "已复制" : "复制意见",
                systemImage: didCopyFeedbackDraft ? "checkmark" : "doc.on.doc",
                font: NotchTypography.rowSecondaryStrong,
                horizontalPadding: 9,
                verticalPadding: 4.5
            ) {
                let pasteboard = NSPasteboard.general
                pasteboard.clearContents()
                pasteboard.setString(session.feedbackDraft, forType: .string)
                didCopyFeedbackDraft = true
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 1_400_000_000)
                    didCopyFeedbackDraft = false
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PulsePalette.amber.opacity(0.11))
    }

    private func prePushWarningBanner(_ warning: String) -> some View {
        let isZeroDiffPrePush = InteractionPromptCard.isZeroDiffPrePushMutation(session.snapshot)
        return HStack(alignment: .center, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(PulsePalette.amber)

            Text(warning)
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.amber.opacity(0.95))
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(warning)

            if isApprovalMode
                && !isOpenHostOnlyMode
                && !isAxDrivenTransport
                && !session.isRequestInvalidated
                && !(isZeroDiffPrePush && !session.isFeedbackComposerVisible) {
                InteractionActionButton(
                    title: "退回拆步",
                    tint: PulsePalette.amber,
                    style: .filled,
                    isDisabled: session.isSubmitting
                ) {
                    withAnimation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.9)) {
                        session.feedbackDraft = ApprovalDiffReviewSession.splitStepFeedbackTemplate
                        session.openFeedbackComposer()
                    }
                    isFeedbackFocused = true
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PulsePalette.amber.opacity(0.11))
    }

    private var hasInspectableCommandDrawer: Bool {
        guard isApprovalMode else { return false }
        let rawCommand = (approvalRequest?.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return !rawCommand.isEmpty || !resolvedApprovalTriggerSummary.isEmpty
    }

    private static func formattedInspectableCommandLines(_ rawCommand: String) -> [String] {
        let normalized = rawCommand.replacingOccurrences(of: "\r\n", with: "\n")
        if normalized.contains("\n") {
            return normalized
                .split(separator: "\n", omittingEmptySubsequences: false)
                .map(String.init)
        }
        // 将多仓串行命令按引号外的 ` && ` 拆成清晰逐行，避免横向长串被截成不可读的半截路径。
        var lines: [String] = []
        var current = ""
        var inSingle = false
        var inDouble = false
        var escaped = false
        let chars = Array(normalized)
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if escaped {
                current.append(ch)
                escaped = false
                i += 1
                continue
            }
            if ch == "\\" && !inSingle {
                current.append(ch)
                escaped = true
                i += 1
                continue
            }
            if ch == "'" && !inDouble {
                inSingle.toggle()
                current.append(ch)
                i += 1
                continue
            }
            if ch == "\"" && !inSingle {
                inDouble.toggle()
                current.append(ch)
                i += 1
                continue
            }
            if !inSingle && !inDouble && ch == "&" && i + 1 < chars.count && chars[i + 1] == "&" {
                let piece = current.trimmingCharacters(in: .whitespaces)
                if !piece.isEmpty {
                    lines.append("\(piece) &&")
                }
                current = ""
                i += 2
                continue
            }
            current.append(ch)
            i += 1
        }
        let tail = current.trimmingCharacters(in: .whitespaces)
        if !tail.isEmpty {
            lines.append(tail)
        }
        return lines.isEmpty ? [normalized] : lines
    }

    @ViewBuilder
    private var commandInspectorDrawer: some View {
        let rawCommand = (approvalRequest?.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let triggerSummary = resolvedApprovalTriggerSummary
        let commandLines = Self.formattedInspectableCommandLines(rawCommand)

        let ruleLabel = (approvalRequest?.policyRuleLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let triggerSourceLabel = ruleLabel.isEmpty ? "触发原因" : "规则触发"
        let isLongCommand = commandLines.count > 8 || rawCommand.count > 480

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                if !triggerSummary.isEmpty {
                    HStack(alignment: .top, spacing: 6) {
                        Text(triggerSourceLabel)
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.amber)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .fill(PulsePalette.amber.opacity(0.14))
                            )
                            .fixedSize()

                        Text(triggerSummary)
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(nil)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Text("待执行命令")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                if !rawCommand.isEmpty {
                    InteractionSecondaryChromeButton(
                        title: didCopyCommand ? "已复制" : "复制命令",
                        systemImage: didCopyCommand ? "checkmark" : "doc.on.doc",
                        font: NotchTypography.rowSecondaryStrong,
                        horizontalPadding: 8,
                        verticalPadding: 4
                    ) {
                        let pasteboard = NSPasteboard.general
                        pasteboard.clearContents()
                        pasteboard.setString(rawCommand, forType: .string)
                        didCopyCommand = true
                        Task { @MainActor in
                            try? await Task.sleep(nanoseconds: 1_400_000_000)
                            didCopyCommand = false
                        }
                    }
                }
            }

            if !rawCommand.isEmpty {
                let commandLinesContent = VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(commandLines.enumerated()), id: \.offset) { _, line in
                        Text(line)
                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                            .foregroundStyle(PulsePalette.bodyText)
                            .textSelection(.enabled)
                            .lineLimit(nil)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)

                Group {
                    if isLongCommand {
                        ScrollView(.vertical, showsIndicators: true) {
                            commandLinesContent
                        }
                        .frame(maxHeight: 220)
                    } else {
                        commandLinesContent
                    }
                }
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.black.opacity(0.34))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(PulsePalette.hairline, lineWidth: 0.5)
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color.black.opacity(0.24))
    }

    // MARK: - Split Content (File List + Colored Diff)

    private var splitReviewContent: some View {
        GeometryReader { proxy in
            let clampedWidth = session.clampedSidebarWidth(
                session.sidebarWidth,
                availableWidth: proxy.size.width
            )

            HStack(spacing: 0) {
                if !session.isSidebarCollapsed {
                    leftFileSidebar
                        .frame(width: clampedWidth)
                        .frame(maxHeight: .infinity)
                        .background(Self.sidebarBackground)

                    SplitPaneResizeDivider(
                        currentWidth: clampedWidth,
                        onDragWidth: { candidate, persist in
                            session.updateSidebarWidth(
                                candidate,
                                availableWidth: proxy.size.width,
                                persist: persist
                            )
                        },
                        onResetWidth: {
                            session.resetSidebarWidth()
                        }
                    )
                    .zIndex(10)
                }

                rightDiffDetailPane
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Self.diffBackground)
            }
            .coordinateSpace(name: "diffReviewSplit")
        }
    }

    private var leftFileSidebar: some View {
        let files = session.snapshot?.files ?? []
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text("文件")
                    .font(NotchTypography.sectionHeader)
                    .foregroundStyle(PulsePalette.secondaryText)

                if let snapshot = session.snapshot, !files.isEmpty {
                    Text(
                        snapshot.hasTruncatedFiles
                            ? "前 \(files.count)/\(snapshot.totalFileCount)"
                            : "\(files.count)"
                    )
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(height: 36)

            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 1)

            if session.isLoading && session.snapshot == nil {
                VStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("正在读取文件改动…")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if files.isEmpty {
                let hasRawCommand = isApprovalMode
                    && !(approvalRequest?.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                VStack(spacing: 6) {
                    Image(systemName: hasRawCommand ? "terminal" : "checkmark.circle")
                        .font(.system(size: 18))
                        .foregroundStyle(PulsePalette.metaText)
                    Text(
                        hasRawCommand
                            ? "工作区暂无已落盘改动"
                            : (session.snapshot?.emptyReason ?? "暂无可展示的文件改动")
                    )
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)
                    if hasRawCommand {
                        Text("右侧已展开待执行完整命令")
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(PulsePalette.metaText)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 16)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let snapshot = session.snapshot, snapshot.isMultiRepo {
                ScrollView(.vertical, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(snapshot.repoGroups) { group in
                            let groupFiles = files.filter { file in
                                if let root = file.repoRoot, !root.isEmpty {
                                    return FileDiffReader.canonicalizePath(root) == FileDiffReader.canonicalizePath(group.repoRoot)
                                        || root == group.repoRoot
                                }
                                return file.repoDisplayName == group.repoDisplayName
                            }
                            let isCollapsed = session.collapsedRepoRoots.contains(group.repoRoot)
                            let pushBranch = group.pushTargetLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                            let repoCommit = group.commitSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                            let groupHelpParts = [
                                "\(group.repoDisplayName) — \(group.repoRoot)",
                                pushBranch.isEmpty ? nil : "推送至 \(pushBranch)",
                                repoCommit.isEmpty ? nil : repoCommit,
                            ].compactMap { $0 }

                            VStack(alignment: .leading, spacing: 2) {
                                Button {
                                    session.toggleRepoCollapsed(group.repoRoot)
                                } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                                                .font(.system(size: 8.5, weight: .semibold))
                                                .foregroundStyle(PulsePalette.metaText)
                                                .frame(width: 10)

                                            Text(group.repoDisplayName)
                                                .font(NotchTypography.rowSecondaryStrong)
                                                .foregroundStyle(PulsePalette.primaryText)
                                                .lineLimit(1)
                                                .truncationMode(.middle)

                                            Text("\(groupFiles.count)")
                                                .font(NotchTypography.microBadgeMono)
                                                .monospacedDigit()
                                                .foregroundStyle(PulsePalette.metaText)

                                            Spacer(minLength: 4)

                                            if group.addedLines > 0 || group.deletedLines > 0 {
                                                HStack(spacing: 4) {
                                                    if group.addedLines > 0 {
                                                        Text("+\(group.addedLines)")
                                                            .foregroundStyle(PulsePalette.emerald)
                                                    }
                                                    if group.deletedLines > 0 {
                                                        Text("-\(group.deletedLines)")
                                                            .foregroundStyle(PulsePalette.coral)
                                                    }
                                                }
                                                .font(NotchTypography.microBadgeMonoStrong)
                                                .monospacedDigit()
                                                .fixedSize()
                                            }
                                        }

                                        if !pushBranch.isEmpty {
                                            HStack(spacing: 4) {
                                                Image(systemName: "arrow.up.right")
                                                    .font(.system(size: 8, weight: .semibold))
                                                    .foregroundStyle(PulsePalette.amber.opacity(0.75))
                                                Text(pushBranch)
                                                    .font(.system(size: 10, weight: .regular, design: .monospaced))
                                                    .foregroundStyle(PulsePalette.metaText)
                                                    .lineLimit(1)
                                                    .truncationMode(.middle)
                                            }
                                            .padding(.leading, 16)
                                        }
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                                .help(groupHelpParts.joined(separator: "\n"))

                                if !isCollapsed {
                                    if groupFiles.isEmpty {
                                        Text(group.emptyReason ?? "暂无可展示改动")
                                            .font(NotchTypography.microBadge)
                                            .foregroundStyle(PulsePalette.metaText)
                                            .lineLimit(2)
                                            .padding(.horizontal, 16)
                                            .padding(.vertical, 4)
                                    } else {
                                        ForEach(groupFiles) { item in
                                            let fileFindings = findings(for: item)
                                            DiffReviewSidebarRow(
                                                item: item,
                                                displayPathOverride: item.repoRelativePath ?? item.relativePath,
                                                isSelected: item.relativePath == session.selectedFile?.relativePath,
                                                fileFindings: fileFindings,
                                                onSelect: {
                                                    session.selectFile(item.relativePath)
                                                }
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 8)
                }
            } else {
                ScrollView(.vertical, showsIndicators: true) {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(files) { item in
                            let fileFindings = findings(for: item)
                            DiffReviewSidebarRow(
                                item: item,
                                isSelected: item.relativePath == session.selectedFile?.relativePath,
                                fileFindings: fileFindings,
                                onSelect: {
                                    session.selectFile(item.relativePath)
                                }
                            )
                        }
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 7)
                }
            }

            if let snapshot = session.snapshot, snapshot.hiddenNoiseFileCount > 0 {
                hiddenNoiseFooterStrip(count: snapshot.hiddenNoiseFileCount)
            }
        }
    }

    @ViewBuilder
    private func hiddenNoiseFooterStrip(count: Int) -> some View {
        let stagesAll = session.targets.contains(where: \.stagesAll)
        VStack(spacing: 0) {
            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 1)

            HStack(spacing: 5) {
                Image(systemName: stagesAll ? "exclamationmark.triangle" : "line.3.horizontal.decrease")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(stagesAll ? PulsePalette.amber.opacity(0.85) : PulsePalette.metaText)

                Text("已过滤 \(count) 个缓存/隐藏目录文件")
                    .font(NotchTypography.microBadge)
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.white.opacity(0.02))
            .help(
                stagesAll
                    ? "检测到 git add . / -A，可能暂存这些缓存或隐藏目录文件，建议检查 .gitignore"
                    : "已自动过滤未追踪的构建缓存与工具隐藏目录文件"
            )
        }
    }

    private func findings(for item: ApprovalChangedFileItem) -> [SilentRiskFinding] {
        let primary = findings(for: item.relativePath)
        if !primary.isEmpty { return primary }
        if let repoRel = item.repoRelativePath, repoRel != item.relativePath {
            return findings(for: repoRel)
        }
        return []
    }

    private func findings(for relativePath: String) -> [SilentRiskFinding] {
        guard let report = waveSilentRisk, !report.findings.isEmpty else { return [] }
        let normTarget = SilentRiskReviewBucketer.normalizePath(relativePath)
        guard !normTarget.isEmpty else { return [] }
        return report.findings
            .filter { finding in
                let normFinding = SilentRiskReviewBucketer.normalizePath(finding.filePath)
                guard !normFinding.isEmpty else { return false }
                return normFinding == normTarget || normTarget.hasSuffix("/" + normFinding)
            }
            .sorted { lhs, rhs in
                if lhs.isHigh != rhs.isHigh {
                    return lhs.isHigh && !rhs.isHigh
                }
                if lhs.isUnverifiedOnlyCode != rhs.isUnverifiedOnlyCode {
                    return !lhs.isUnverifiedOnlyCode && rhs.isUnverifiedOnlyCode
                }
                return false
            }
    }

    // MARK: - Right Colored Diff Pane

    @ViewBuilder
    private var rightDiffDetailPane: some View {
        if let selectedFile = session.selectedFile {
            let fileFindings = findings(for: selectedFile)
            let riskSeverityByLine: [Int: Bool] = {
                var map: [Int: Bool] = [:]
                for finding in fileFindings where !finding.isUnverifiedOnlyCode {
                    guard let line = finding.line, line > 0 else { continue }
                    map[line] = (map[line] ?? false) || finding.isHigh
                }
                return map
            }()
            let isWrapped = session.isSoftWrapActive(for: selectedFile)
            let usesSingleGutter = !selectedFile.preview.lines.contains {
                $0.kind != .meta && $0.oldLineNumber != nil && $0.oldLineNumber != $0.newLineNumber
            }

            VStack(spacing: 0) {
                fileDetailHeader(file: selectedFile)

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)

                selectedRepoContextStrip(for: selectedFile)

                if !fileFindings.isEmpty {
                    waveRiskSummaryStrip(findings: fileFindings, file: selectedFile)

                    Rectangle()
                        .fill(PulsePalette.hairline)
                        .frame(height: 1)
                }

                if selectedFile.preview.lines.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "doc.text")
                            .font(.system(size: 20))
                            .foregroundStyle(PulsePalette.metaText)
                        Text(selectedFile.preview.emptyReason ?? "暂无可展示的文本差异")
                            .font(NotchTypography.rowPrimaryRegular)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(24)
                } else {
                    GeometryReader { proxy in
                        if isWrapped {
                            ScrollView(.vertical, showsIndicators: true) {
                                LazyVStack(alignment: .leading, spacing: 0) {
                                    ForEach(selectedFile.preview.lines) { line in
                                        diffLineRow(
                                            line,
                                            riskSeverityByLine: riskSeverityByLine,
                                            usesSingleGutter: usesSingleGutter,
                                            isSoftWrapped: true
                                        )
                                    }
                                }
                                .textSelection(.enabled)
                                .padding(.vertical, 6)
                                .frame(width: max(1, proxy.size.width), alignment: .topLeading)
                                .frame(minHeight: max(1, proxy.size.height), alignment: .topLeading)
                            }
                        } else {
                            let requiredWidth = max(
                                max(1, proxy.size.width),
                                Self.requiredHorizontalContentWidth(
                                    for: selectedFile.preview.lines,
                                    usesSingleGutter: usesSingleGutter
                                )
                            )
                            ScrollView([.vertical, .horizontal], showsIndicators: true) {
                                LazyVStack(alignment: .leading, spacing: 0) {
                                    ForEach(selectedFile.preview.lines) { line in
                                        diffLineRow(
                                            line,
                                            riskSeverityByLine: riskSeverityByLine,
                                            usesSingleGutter: usesSingleGutter,
                                            isSoftWrapped: false
                                        )
                                    }
                                }
                                .textSelection(.enabled)
                                .padding(.vertical, 6)
                                .frame(width: requiredWidth, alignment: .topLeading)
                                .frame(minHeight: max(1, proxy.size.height), alignment: .topLeading)
                            }
                        }
                    }
                }
            }
        } else if session.isLoading {
            VStack(spacing: 8) {
                ProgressView()
                Text("正在加载代码差异…")
                    .font(NotchTypography.rowPrimary)
                    .foregroundStyle(PulsePalette.secondaryText)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if isApprovalMode,
                  let rawCommand = approvalRequest?.command?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawCommand.isEmpty {
            approvalCommandFallbackPane(rawCommand: rawCommand)
        } else {
            let hasPrePushWarning = session.snapshot?.prePushWarning != nil
            VStack(spacing: 8) {
                Image(systemName: hasPrePushWarning ? "exclamationmark.triangle.fill" : "doc.plaintext")
                    .font(.system(size: 22))
                    .foregroundStyle(hasPrePushWarning ? PulsePalette.amber : PulsePalette.metaText)
                Text(session.snapshot?.emptyReason ?? "请选择左侧文件查看详细改动")
                    .font(NotchTypography.rowPrimaryRegular)
                    .foregroundStyle(hasPrePushWarning ? PulsePalette.amber.opacity(0.95) : PulsePalette.secondaryText)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 460)
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var resolvedApprovalTriggerSummary: String {
        guard isApprovalMode, let request = approvalRequest else { return "" }
        let headline = (request.brief?.headline ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let ruleLabel = (request.policyRuleLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let reason = (request.reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var parts: [String] = []
        for candidate in [ruleLabel, headline, reason] where !candidate.isEmpty {
            if !parts.contains(where: { $0.contains(candidate) || candidate.contains($0) }) {
                parts.append(candidate)
            }
        }
        return parts.joined(separator: " · ")
    }

    private func approvalCommandFallbackPane(rawCommand: String) -> some View {
        let lines = rawCommand
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map(String.init)
        let triggerSummary = resolvedApprovalTriggerSummary

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "terminal")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PulsePalette.amber)

                Text("待执行完整命令")
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .fixedSize()

                Spacer(minLength: 6)

                Text("\(lines.count) 行")
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()

                InteractionSecondaryChromeButton(
                    title: didCopyCommand ? "已复制" : "复制命令",
                    systemImage: didCopyCommand ? "checkmark" : "doc.on.doc",
                    font: NotchTypography.rowSecondaryStrong,
                    horizontalPadding: 8,
                    verticalPadding: 4
                ) {
                    let pasteboard = NSPasteboard.general
                    pasteboard.clearContents()
                    pasteboard.setString(rawCommand, forType: .string)
                    didCopyCommand = true
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_400_000_000)
                        didCopyCommand = false
                    }
                }
            }
            .padding(.horizontal, 14)
            .frame(height: 36)
            .background(Color.black.opacity(0.20))

            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 1)

            if !triggerSummary.isEmpty {
                Text(triggerSummary)
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(Color.black.opacity(0.16))

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)
            }

            GeometryReader { proxy in
                ScrollView(.vertical, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                            let lower = line.lowercased()
                            let isPushLine = lower.contains("git push")
                            let isCommitLine = !isPushLine && (lower.contains("git commit") || lower.contains("git add"))
                            let rowBg: Color = {
                                if isPushLine { return PulsePalette.amber.opacity(0.14) }
                                if isCommitLine { return PulsePalette.sky.opacity(0.09) }
                                return Color.clear
                            }()
                            let textColor: Color = {
                                if isPushLine { return PulsePalette.amber }
                                if isCommitLine { return PulsePalette.sky }
                                return PulsePalette.bodyText
                            }()

                            HStack(alignment: .top, spacing: 10) {
                                Text("\(index + 1)")
                                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.tertiaryText)
                                    .frame(width: 30, alignment: .trailing)

                                Text(line.isEmpty ? " " : line)
                                    .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                                    .foregroundStyle(textColor)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 3)
                            .background(rowBg)
                        }
                    }
                    .textSelection(.enabled)
                    .padding(.vertical, 8)
                    .frame(width: max(1, proxy.size.width), alignment: .topLeading)
                    .frame(minHeight: max(1, proxy.size.height), alignment: .topLeading)
                }
            }
        }
    }

    private func selectedRepoContext(for file: ApprovalChangedFileItem) -> (pushTarget: String?, commitSummary: String?) {
        guard let snapshot = session.snapshot else { return (nil, nil) }
        if snapshot.isMultiRepo {
            let matchedGroup = snapshot.repoGroups.first { group in
                if let root = file.repoRoot, !root.isEmpty {
                    return FileDiffReader.canonicalizePath(root) == FileDiffReader.canonicalizePath(group.repoRoot)
                        || root == group.repoRoot
                }
                return file.repoDisplayName == group.repoDisplayName
            }
            let push = matchedGroup?.pushTargetLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
            let commit = matchedGroup?.commitSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (
                (push?.isEmpty == false) ? push : nil,
                (commit?.isEmpty == false) ? commit : nil
            )
        }
        let push = snapshot.pushTargetLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let commit = snapshot.commitSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (
            (push?.isEmpty == false) ? push : nil,
            (commit?.isEmpty == false) ? commit : nil
        )
    }

    @ViewBuilder
    private func selectedRepoContextStrip(for file: ApprovalChangedFileItem) -> some View {
        let ctx = selectedRepoContext(for: file)
        if ctx.pushTarget != nil || ctx.commitSummary != nil {
            let firstCommitLine = ctx.commitSummary?
                .split(separator: "\n", omittingEmptySubsequences: true)
                .first
                .map(String.init)
            let commitParts: (hash: String?, subject: String)? = firstCommitLine.map { line in
                if let spaceIdx = line.firstIndex(of: " ") {
                    let prefix = String(line[..<spaceIdx])
                    let rest = String(line[line.index(after: spaceIdx)...]).trimmingCharacters(in: .whitespaces)
                    if prefix.count >= 6 && prefix.count <= 12 && prefix.allSatisfy(\.isHexDigit) && !rest.isEmpty {
                        return (prefix, rest)
                    }
                }
                return (nil, line)
            }

            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    if let pushTarget = ctx.pushTarget {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(PulsePalette.amber.opacity(0.85))
                            Text(pushTarget)
                                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(PulsePalette.bodyText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .frame(maxWidth: 240, alignment: .leading)
                        .layoutPriority(0)
                    }

                    if ctx.pushTarget != nil && commitParts != nil {
                        Text("·")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.tertiaryText)
                    }

                    if let commitParts {
                        HStack(spacing: 6) {
                            if let hash = commitParts.hash {
                                Text(hash)
                                    .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                                    .foregroundStyle(PulsePalette.metaText)
                                    .fixedSize()
                            }
                            Text(commitParts.subject)
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .layoutPriority(1)
                    } else {
                        Spacer(minLength: 0)
                    }
                }
                .padding(.horizontal, 12)
                .frame(height: 28)
                .background(Color.black.opacity(0.18))
                .help([ctx.pushTarget.map { "推送至 \($0)" }, ctx.commitSummary].compactMap { $0 }.joined(separator: "\n"))

                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(height: 1)
            }
        }
    }

    private func fileDetailHeader(file: ApprovalChangedFileItem) -> some View {
        let maxLinesLimit = session.snapshot?.maxLinesPerFileLimit ?? ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
        let contentLineCount = file.preview.lines.filter { $0.kind != .meta }.count

        let isMultiRepo = session.snapshot?.isMultiRepo == true

        return HStack(spacing: 8) {
            HStack(spacing: 5) {
                if isMultiRepo, let repoName = file.repoDisplayName, !repoName.isEmpty {
                    Text(repoName)
                        .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .fixedSize()

                    Text("/")
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(PulsePalette.tertiaryText)
                }

                Text(isMultiRepo ? (file.repoRelativePath ?? file.relativePath) : file.relativePath)
                    .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
            }

            if file.addedCount > 0 || file.removedCount > 0 {
                HStack(spacing: 4) {
                    if file.addedCount > 0 {
                        Text("+\(file.addedCount)")
                            .foregroundStyle(PulsePalette.emerald)
                    }
                    if file.removedCount > 0 {
                        Text("-\(file.removedCount)")
                            .foregroundStyle(PulsePalette.coral)
                    }
                }
                .font(NotchTypography.rowSecondaryMonoStrong)
                .monospacedDigit()
                .fixedSize()
            } else if contentLineCount > 0 {
                Text("共 \(contentLineCount) 行")
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()
            }

            if file.preview.isTruncated {
                Text("前 \(maxLinesLimit) 行")
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(PulsePalette.amber)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                            .fill(PulsePalette.amber.opacity(0.12))
                    )
                    .fixedSize()
            }

            Spacer(minLength: 8)

            if isApprovalMode && !isOpenHostOnlyMode && !isAxDrivenTransport {
                InteractionSecondaryChromeButton(
                    title: "对此文件提意见",
                    systemImage: "text.bubble",
                    font: NotchTypography.rowSecondaryStrong,
                    horizontalPadding: 8,
                    verticalPadding: 4,
                    warmHoverAccent: true
                ) {
                    session.prefillFeedback(forFile: file.relativePath)
                }
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 36)
        .background(Self.subheaderBackground)
    }

    private func waveRiskSummaryStrip(
        findings: [SilentRiskFinding],
        file: ApprovalChangedFileItem
    ) -> some View {
        let hasHigh = findings.contains(where: \.isHigh)
        let accentTint = hasHigh ? PulsePalette.coral : PulsePalette.warn
        let resolvedFileURL = resolveInspectableURL(for: file)

        return VStack(alignment: .leading, spacing: 4) {
            ForEach(findings) { finding in
                let rowTint = finding.isHigh ? PulsePalette.coral : PulsePalette.warn
                let iconName = finding.isUnverifiedOnlyCode
                    ? (finding.label == "沙箱待重跑" ? "lock.shield.fill" : "clock.badge.questionmark")
                    : "exclamationmark.triangle.fill"

                HStack(alignment: .center, spacing: 6) {
                    Image(systemName: iconName)
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(rowTint)

                    Text("\(finding.label) · \(finding.detail)")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)

                    if let line = finding.line, line > 0 {
                        if let resolvedFileURL {
                            Button {
                                FileEditorLauncher.openFile(
                                    resolvedFileURL,
                                    preferredAgentType: resolvedPreferredAgentType,
                                    line: line
                                )
                            } label: {
                                Text("L\(line) ↗")
                                    .font(NotchTypography.microBadgeMonoStrong)
                                    .foregroundStyle(rowTint)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1.5)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(rowTint.opacity(0.14))
                                    )
                                    .overlay(
                                        Capsule(style: .continuous)
                                            .stroke(rowTint.opacity(0.32), lineWidth: 0.75)
                                    )
                                    .fixedSize()
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                            .help("在编辑器中打开第 \(line) 行")
                        } else {
                            Text("L\(line)")
                                .font(NotchTypography.microBadgeMonoStrong)
                                .foregroundStyle(rowTint)
                                .fixedSize()
                        }
                    }

                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(accentTint.opacity(0.09))
    }

    @ViewBuilder
    private func diffLineRow(
        _ line: GitDiffLine,
        riskSeverityByLine: [Int: Bool] = [:],
        usesSingleGutter: Bool,
        isSoftWrapped: Bool
    ) -> some View {
        if line.kind == .meta {
            Group {
                if isSoftWrapped {
                    Text(line.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Text(line.text)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .font(.system(size: 11, weight: .medium, design: .monospaced))
            .foregroundStyle(PulsePalette.sky.opacity(0.90))
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PulsePalette.sky.opacity(0.065))
        } else {
            let textColor: Color = {
                switch line.kind {
                case .meta: return PulsePalette.sky.opacity(0.90)
                case .added: return PulsePalette.emerald
                case .removed: return PulsePalette.coral
                case .context: return PulsePalette.primaryText.opacity(0.84)
                }
            }()

            let baseBackground: Color = {
                switch line.kind {
                case .added: return PulsePalette.emerald.opacity(0.10)
                case .removed: return PulsePalette.coral.opacity(0.10)
                case .meta: return PulsePalette.sky.opacity(0.065)
                case .context: return Color.clear
                }
            }()

            let matchedRiskIsHigh: Bool? = {
                if let newLine = line.newLineNumber, let isHigh = riskSeverityByLine[newLine] {
                    return isHigh
                }
                if let oldLine = line.oldLineNumber, let isHigh = riskSeverityByLine[oldLine] {
                    return isHigh
                }
                return nil
            }()
            let riskTint: Color? = matchedRiskIsHigh.map { $0 ? PulsePalette.coral : PulsePalette.amber }
            let rowBackground = riskTint.map { $0.opacity(0.14) } ?? baseBackground

            let gutterDividerOffset: CGFloat = usesSingleGutter ? 56 : 89

            HStack(alignment: .top, spacing: 0) {
                if usesSingleGutter {
                    let lineNumText = (line.newLineNumber ?? line.oldLineNumber).map(String.init) ?? ""
                    HStack(spacing: 3) {
                        if let riskTint {
                            Circle()
                                .fill(riskTint)
                                .frame(width: 4.5, height: 4.5)
                        }
                        Spacer(minLength: 0)
                        Text(lineNumText)
                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(riskTint ?? PulsePalette.metaText.opacity(0.70))
                    }
                    .frame(width: 42, alignment: .trailing)
                    .padding(.leading, 6)
                    .padding(.trailing, 8)
                    .padding(.top, 1)
                } else {
                    let oldText = line.oldLineNumber.map(String.init) ?? ""
                    let newText = line.newLineNumber.map(String.init) ?? ""

                    HStack(spacing: 3) {
                        if let riskTint {
                            Circle()
                                .fill(riskTint)
                                .frame(width: 4.5, height: 4.5)
                        }
                        Spacer(minLength: 0)
                        Text(oldText)
                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(riskTint ?? PulsePalette.metaText.opacity(0.70))
                    }
                    .frame(width: 36, alignment: .trailing)
                    .padding(.leading, 4)
                    .padding(.trailing, 5)
                    .padding(.top, 1)

                    Text(newText)
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(riskTint ?? PulsePalette.metaText.opacity(0.70))
                        .frame(width: 36, alignment: .trailing)
                        .padding(.trailing, 8)
                        .padding(.top, 1)
                }

                if isSoftWrapped {
                    Text(line.text)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(textColor)
                        .lineSpacing(2.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 11)
                        .padding(.trailing, 14)
                } else {
                    Text(line.text)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(textColor)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.leading, 11)
                        .padding(.trailing, 16)
                }
            }
            .padding(.vertical, isSoftWrapped ? 2.5 : 1.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(Color.white.opacity(0.06))
                    .frame(width: 1)
                    .padding(.leading, gutterDividerOffset)
            }
            .background(rowBackground)
        }
    }

    // MARK: - Bottom Approval Loop Bar

    private var bottomApprovalBar: some View {
        VStack(alignment: .leading, spacing: 9) {
            if session.isFeedbackComposerVisible, !isOpenHostOnlyMode, !isAxDrivenTransport {
                feedbackComposerSection
            }

            if !isAxDrivenTransport,
               !isOpenHostOnlyMode,
               effectiveBrief?.riskLevel == .high,
               let suggestion = effectiveBrief?.denyRuleSuggestion {
                persistDenyRuleRow(suggestion)
            }

            if let request = approvalRequest, let brief = effectiveBrief {
                let command = (request.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let excerpt = ApprovalCommandExcerptBuilder.build(
                    command: command,
                    request: request,
                    persistedRules: store.approvalAudit.persistedRules,
                    brief: brief
                )
                let presentation = ApprovalHeadlinePresentation.resolve(
                    request: request,
                    persistedRules: store.approvalAudit.persistedRules,
                    brief: brief,
                    excerpt: excerpt,
                    isPlanReviewMode: pipeline?.mode == .planReview,
                    isAxDrivenTransport: isAxDrivenTransport
                )
                let hasElevatedRisk = brief.riskLevel == .high || presentation.incidentalHighRiskHeadline != nil
                if hasElevatedRisk {
                    let barText = if let incidental = presentation.incidentalHighRiskHeadline {
                        "\(presentation.headline) · 附带高危：\(incidental)"
                    } else {
                        presentation.headline
                    }
                    let dotColor = (presentation.isExplicitPolicyRule
                        && presentation.incidentalHighRiskHeadline != nil)
                        ? PulsePalette.amber
                        : riskColor(for: brief.riskLevel)

                    HStack(spacing: 6) {
                        Circle()
                            .fill(dotColor)
                            .frame(width: 6, height: 6)
                        Text(barText)
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 0)
                    }
                }
            }

            approvalActionButtons
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(Color.white.opacity(0.025))
    }

    private var feedbackComposerSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text("告诉 AI 哪里不对或怎么改，发送后会按你的意见修改，不会中断任务")
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.secondaryText)

            HStack(spacing: 6) {
                ForEach(Self.quickChips, id: \.self) { chip in
                    DiffReviewQuickChipButton(title: chip) {
                        session.feedbackDraft = chip
                        isFeedbackFocused = true
                    }
                }
                Spacer(minLength: 0)
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField(
                    "输入修改意见（例如：请修改 Payment.swift：去掉硬编码密钥）…",
                    text: $session.feedbackDraft,
                    axis: .vertical
                )
                .textFieldStyle(.plain)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(2...4)
                .focused($isFeedbackFocused)
                .onSubmit {
                    if session.hasFeedbackText {
                        submitDeny(withReason: true)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.black.opacity(0.42))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(PulsePalette.coral.opacity(0.40), lineWidth: 1)
                )

                InteractionActionButton(
                    title: "收起",
                    style: .neutral
                ) {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
                        session.collapseFeedbackComposer()
                    }
                    isFeedbackFocused = false
                }
            }

            if effectiveBrief?.riskLevel != .high,
               let suggestion = effectiveBrief?.denyRuleSuggestion {
                persistDenyRuleRow(suggestion)
            }
        }
        .transition(.opacity)
    }

    @ViewBuilder
    private var approvalActionButtons: some View {
        if isOpenHostOnlyMode {
            HStack(spacing: 8) {
                Spacer(minLength: 12)

                if !AXIsProcessTrusted() {
                    InteractionActionButton(
                        title: "去系统设置授权",
                        style: .neutral
                    ) {
                        PermissionDragOverlay.shared.openAccessibilitySettingsAndShow()
                    }
                }

                InteractionActionButton(
                    title: "交回原窗口处理",
                    tint: PulsePalette.sky,
                    style: .filled,
                    isDisabled: session.isSubmitting
                ) {
                    onOpenHostFallback()
                }
            }
        } else if isAxDrivenTransport {
            let radioOptions = approvalRequest?.questions?.first?.options ?? []

            HStack(spacing: 8) {
                InteractionActionButton(
                    title: "拒绝",
                    tint: PulsePalette.coral,
                    style: .ghostDestructive,
                    isDisabled: session.isSubmitting
                ) {
                    onSubmitNativeAx(.deny)
                }

                Spacer(minLength: 12)

                HStack(spacing: 8) {
                    if effectiveBrief?.riskLevel != .high,
                       radioOptions.contains(where: { $0.localizedCaseInsensitiveContains("always allow") }) {
                        InteractionActionButton(
                            title: "原窗口永久允许",
                            style: .neutral,
                            isDisabled: session.isSubmitting
                        ) {
                            onSubmitNativeAx(.allowAlways)
                        }
                    }

                    InteractionActionButton(
                        title: "允许本次",
                        tint: PulsePalette.emerald,
                        style: .filled,
                        isDisabled: session.isSubmitting
                    ) {
                        onSubmitNativeAx(.allowOnce)
                    }
                }
            }
        } else {
            let hasFeedback = session.hasFeedbackText

            HStack(spacing: 8) {
                HStack(spacing: 7) {
                    if !session.isFeedbackComposerVisible {
                        InteractionSecondaryChromeButton(
                            title: "退回修改",
                            systemImage: "arrow.uturn.backward.circle",
                            font: NotchTypography.rowSecondaryStrong,
                            horizontalPadding: 10,
                            verticalPadding: 5.5,
                            warmHoverAccent: true,
                            isDisabled: session.isSubmitting
                        ) {
                            withAnimation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.9)) {
                                session.openFeedbackComposer()
                            }
                            isFeedbackFocused = true
                        }
                        .accessibilityLabel("退回修改")
                        .help("写明修改意见并退回给 AI，AI 会按意见修改后继续，不会中止任务")

                        InteractionActionButton(
                            title: "拒绝",
                            tint: PulsePalette.coral,
                            style: .ghostDestructive,
                            isDisabled: session.isSubmitting || session.isRequestInvalidated
                        ) {
                            submitDeny(withReason: false)
                        }
                        .help("不附原因直接拒绝并拦截本次操作")
                    } else {
                        InteractionActionButton(
                            title: "发送意见并退回",
                            tint: hasFeedback ? PulsePalette.coral : PulsePalette.bodyText,
                            style: hasFeedback ? .filled : .neutral,
                            isDisabled: !hasFeedback || session.isSubmitting || session.isRequestInvalidated
                        ) {
                            submitDeny(withReason: true)
                        }

                        InteractionActionButton(
                            title: "直接拒绝",
                            tint: PulsePalette.coral,
                            style: .ghostDestructive,
                            isDisabled: session.isSubmitting || session.isRequestInvalidated
                        ) {
                            submitDeny(withReason: false)
                        }
                    }
                }

                Spacer(minLength: 12)

                HStack(spacing: 8) {
                    let isZeroDiffPrePush = InteractionPromptCard.isZeroDiffPrePushMutation(session.snapshot)

                    if let agentType = approvalRequest?.agentType,
                       InteractionPromptCard.allowsSessionAlwaysAllowButton(
                           agentType: agentType,
                           riskLevel: effectiveBrief?.riskLevel,
                           snapshot: session.snapshot,
                           policyRuleSources: approvalRequest?.policyRuleSources,
                           prePushInlineMutation: approvalRequest?.prePushInlineMutation
                       ) {
                        InteractionActionButton(
                            title: "本会话同类免审",
                            style: .neutral,
                            isDisabled: session.isSubmitting || session.isRequestInvalidated
                        ) {
                            onSubmitProtocol(.alwaysAllow, nil, nil, nil)
                        }
                    }

                    if isZeroDiffPrePush && !session.isFeedbackComposerVisible {
                        InteractionActionButton(
                            title: "无 Diff 仍放行",
                            style: .neutral,
                            isDisabled: session.isSubmitting || session.isRequestInvalidated
                        ) {
                            onSubmitProtocol(.allow, nil, nil, nil)
                        }

                        InteractionActionButton(
                            title: "退回拆步",
                            tint: PulsePalette.amber,
                            style: .filled,
                            isDisabled: session.isSubmitting || session.isRequestInvalidated
                        ) {
                            onSubmitProtocol(
                                .deny,
                                "用户在改动审阅浮窗退回了本次操作并给出修改意见：「\(ApprovalDiffReviewSession.splitStepFeedbackTemplate)」。请不要中止任务，直接按此意见修改并重新验证后再继续。",
                                nil,
                                nil
                            )
                        }
                        .help("一键退回并要求 AI 先落盘修改供审阅 Diff，再执行推送")
                    } else {
                        InteractionActionButton(
                            title: supportsAlwaysAllowHook ? "允许本次" : "允许执行",
                            tint: PulsePalette.emerald,
                            style: (session.isFeedbackComposerVisible && hasFeedback) ? .neutral : .filled,
                            isDisabled: session.isSubmitting || session.isRequestInvalidated
                        ) {
                            onSubmitProtocol(.allow, nil, nil, nil)
                        }
                    }
                }
            }
        }
    }

    private func persistDenyRuleRow(_ suggestion: ApprovalDenyRuleSuggestion) -> some View {
        let displayLabel = suggestion.displayLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let checkboxText = displayLabel.isEmpty
            ? "以后自动拦截此类命令"
            : "以后自动拦截「\(displayLabel)」"
        let trimmedReason = suggestion.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let helpText = [
            trimmedReason,
            "可在设置「防误操作与规则 → 自定义规则」取消",
        ]
        .filter { !$0.isEmpty }
        .joined(separator: "\n")

        return Button {
            session.persistDenyRuleChecked.toggle()
        } label: {
            HStack(alignment: .center, spacing: 6) {
                RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                    .fill(session.persistDenyRuleChecked ? PulsePalette.coral : Color.white.opacity(0.04))
                    .frame(width: 13, height: 13)
                    .overlay(
                        RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                            .stroke(
                                session.persistDenyRuleChecked ? PulsePalette.coral : PulsePalette.secondaryText.opacity(0.5),
                                lineWidth: 1.2
                            )
                    )
                    .overlay(
                        Image(systemName: "checkmark")
                            .font(.system(size: 8, weight: .bold))
                            .foregroundStyle(Color.black.opacity(0.88))
                            .opacity(session.persistDenyRuleChecked ? 1 : 0)
                    )

                Text(checkboxText)
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(session.persistDenyRuleChecked ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .help(helpText)
    }

    // MARK: - Helpers

    /// 计算关闭自动换行时 `LazyVStack` 所需的真实横向内容宽度。
    /// macOS SwiftUI 下 `LazyVStack` 默认会被 `ScrollView` 钳制在视口宽度内导致无法向右滚动，
    /// 显式按最宽行测量等宽字体渲染像素宽度，即可同时保留纵向虚拟化与流畅的横向滚动。
    static func requiredHorizontalContentWidth(
        for lines: [GitDiffLine],
        usesSingleGutter: Bool
    ) -> CGFloat {
        guard !lines.isEmpty else { return 0 }
        let topCandidates = lines
            .map { line -> (line: GitDiffLine, weight: Int) in
                var weight = 0
                for scalar in line.text.unicodeScalars {
                    weight += scalar.isASCII ? 1 : 2
                }
                return (line, weight)
            }
            .sorted { $0.weight > $1.weight }
            .prefix(8)

        let codeAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .regular),
        ]
        let metaAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 11, weight: .medium),
        ]
        let gutterWidth: CGFloat = usesSingleGutter ? 68 : 100
        var maxWidth: CGFloat = 0

        for candidate in topCandidates {
            let expanded = candidate.line.text.replacingOccurrences(of: "\t", with: "    ")
            let attrs = candidate.line.kind == .meta ? metaAttrs : codeAttrs
            let measured = ceil((expanded as NSString).size(withAttributes: attrs).width)
            let rowWidth = candidate.line.kind == .meta
                ? (measured + 28)
                : (gutterWidth + measured + 28)
            if rowWidth > maxWidth {
                maxWidth = rowWidth
            }
        }
        return maxWidth
    }

    private func riskColor(for level: ApprovalRiskLevel) -> Color {
        switch level {
        case .high: return PulsePalette.coral
        case .medium: return PulsePalette.amber
        case .low: return PulsePalette.emerald
        }
    }

    private func submitDeny(withReason: Bool) {
        let trimmed = withReason
            ? session.feedbackDraft.trimmingCharacters(in: .whitespacesAndNewlines)
            : ""
        if withReason && trimmed.isEmpty {
            return
        }
        let formattedReason = trimmed.isEmpty
            ? nil
            : "用户在改动审阅浮窗退回了本次操作并给出修改意见：「\(trimmed)」。请不要中止任务，直接按此意见修改并重新验证后再继续。"
        let suggestion = effectiveBrief?.denyRuleSuggestion
        let shouldPersist = !isAxDrivenTransport && session.persistDenyRuleChecked && suggestion != nil
        onSubmitProtocol(
            .deny,
            formattedReason,
            shouldPersist ? true : nil,
            shouldPersist ? suggestion?.regexPattern : nil
        )
    }

    private func resolveInspectableURL(for file: ApprovalChangedFileItem) -> URL? {
        if let repoRoot = file.repoRoot, !repoRoot.isEmpty,
           let repoRel = file.repoRelativePath, !repoRel.isEmpty {
            let candidate = URL(fileURLWithPath: repoRoot, isDirectory: true)
                .appendingPathComponent(repoRel)
                .standardizedFileURL
            if FileManager.default.fileExists(atPath: candidate.path) {
                return candidate
            }
            if let resolved = FileDiffReader.resolveInspectableFileURL(
                cwd: repoRoot,
                filePath: repoRel
            )?.url,
               FileManager.default.fileExists(atPath: resolved.path) {
                return resolved
            }
        }
        if let originalPath = session.originalPathByDisplayPath[file.relativePath],
           let resolved = FileDiffReader.resolveInspectableFileURL(
               cwd: file.repoRoot ?? repoRootPath,
               filePath: originalPath
           )?.url,
           FileManager.default.fileExists(atPath: resolved.path) {
            return resolved
        }
        if let resolved = FileDiffReader.resolveInspectableFileURL(
            cwd: repoRootPath,
            filePath: file.relativePath
        )?.url,
           FileManager.default.fileExists(atPath: resolved.path) {
            return resolved
        }
        return nil
    }

    private func openSelectedFileOrRepoInEditor() {
        if let file = session.selectedFile,
           let fileURL = resolveInspectableURL(for: file) {
            openFileInEditor(file: file, resolvedURL: fileURL)
            return
        }
        let rootURL = URL(fileURLWithPath: repoRootPath, isDirectory: true)
        FileEditorLauncher.openFile(rootURL, preferredAgentType: resolvedPreferredAgentType)
    }

    private func openFileInEditor(file: ApprovalChangedFileItem, resolvedURL: URL? = nil) {
        guard let fileURL = resolvedURL ?? resolveInspectableURL(for: file) else {
            let rootURL = URL(fileURLWithPath: repoRootPath, isDirectory: true)
            FileEditorLauncher.openFile(rootURL, preferredAgentType: resolvedPreferredAgentType)
            return
        }
        let targetLine = file.preview.lines
            .first(where: { $0.kind == .added || $0.kind == .removed })?
            .displayLineNumber
        FileEditorLauncher.openFile(
            fileURL,
            preferredAgentType: resolvedPreferredAgentType,
            line: targetLine
        )
    }
}

// MARK: - Supporting Subviews

private struct DiffReviewToolbarIconButton: View {
    let systemImage: String
    let isActive: Bool
    let tooltip: String
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(isActive ? PulsePalette.primaryText : (isHovered ? PulsePalette.bodyText : PulsePalette.secondaryText))
                .frame(width: 26, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(
                            isActive
                                ? Color.white.opacity(isHovered ? 0.12 : 0.085)
                                : Color.white.opacity(isHovered ? 0.065 : 0.025)
                        )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(Color.white.opacity(isActive ? 0.12 : 0.07), lineWidth: 0.5)
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(.easeOut(duration: 0.12)) {
                    isHovered = hovering
                }
            }
        }
        .help(tooltip)
    }
}

private struct DiffReviewQuickChipButton: View {
    let title: String
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(NotchTypography.microBadgeMedium)
                .foregroundStyle(isHovered ? PulsePalette.coral.opacity(0.95) : PulsePalette.bodyText)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(isHovered ? PulsePalette.coral.opacity(0.11) : Color.white.opacity(0.055))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(
                            isHovered ? PulsePalette.coral.opacity(0.32) : Color.white.opacity(0.11),
                            lineWidth: 0.5
                        )
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(.easeOut(duration: 0.12)) {
                    isHovered = hovering
                }
            }
        }
    }
}

private struct DiffReviewSidebarRow: View {
    let item: ApprovalChangedFileItem
    var displayPathOverride: String? = nil
    let isSelected: Bool
    let fileFindings: [SilentRiskFinding]
    let onSelect: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static func abbreviateHomeDirectory(_ path: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let normalizedHome = home.hasSuffix("/") ? String(home.dropLast()) : home
        guard !normalizedHome.isEmpty else { return path }
        if path == normalizedHome {
            return "~"
        }
        if path.hasPrefix(normalizedHome + "/") {
            return "~" + String(path.dropFirst(normalizedHome.count))
        }
        return path
    }

    var body: some View {
        let shownPath = displayPathOverride ?? item.relativePath
        let nsPath = shownPath as NSString
        let rawFileName = nsPath.lastPathComponent
        let fileName = rawFileName.isEmpty ? shownPath : rawFileName
        let rawDirName = nsPath.deletingLastPathComponent
        let abbreviatedDir = Self.abbreviateHomeDirectory(rawDirName)
        let showDir = !abbreviatedDir.isEmpty && abbreviatedDir != "." && abbreviatedDir != "/"
        let riskDotColor: Color? = {
            guard !fileFindings.isEmpty else { return nil }
            if fileFindings.contains(where: \.isHigh) {
                return PulsePalette.coral
            }
            return PulsePalette.warn
        }()
        let rowHelp: String = {
            if fileFindings.isEmpty { return item.relativePath }
            let notes = fileFindings.prefix(3).map { "[\($0.label)] \($0.detail)" }.joined(separator: "\n")
            return "\(item.relativePath)\n\(notes)"
        }()

        Button(action: onSelect) {
            HStack(alignment: .center, spacing: 7) {
                statusBadge(for: item.statusCode)

                VStack(alignment: .leading, spacing: 1.5) {
                    HStack(spacing: 5) {
                        Text(fileName)
                            .font(isSelected ? NotchTypography.rowPrimaryStrong : NotchTypography.rowPrimary)
                            .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.bodyText)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        if let riskDotColor {
                            Circle()
                                .fill(riskDotColor)
                                .frame(width: 6, height: 6)
                        }
                    }

                    if showDir {
                        Text(abbreviatedDir)
                            .font(NotchTypography.microBadgeMono)
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.head)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if item.addedCount > 0 || item.removedCount > 0 {
                    HStack(spacing: 3.5) {
                        if item.addedCount > 0 {
                            Text("+\(item.addedCount)")
                                .font(NotchTypography.microBadgeMonoStrong)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.emerald)
                        }
                        if item.removedCount > 0 {
                            Text("-\(item.removedCount)")
                                .font(NotchTypography.microBadgeMonoStrong)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.coral)
                        }
                    }
                    .fixedSize()
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                    .fill(
                        isSelected
                            ? Color.white.opacity(0.085)
                            : (isHovered ? Color.white.opacity(0.045) : Color.clear)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                    .stroke(isSelected ? Color.white.opacity(0.11) : Color.clear, lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6.5, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(.easeOut(duration: 0.12)) {
                    isHovered = hovering
                }
            }
        }
        .help(rowHelp)
    }

    @ViewBuilder
    private func statusBadge(for code: String) -> some View {
        if code == "P" {
            Image(systemName: "doc.text")
                .font(.system(size: 9, weight: .medium))
                .foregroundStyle(PulsePalette.metaText)
                .frame(width: 18, height: 16)
                .background(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .fill(Color.white.opacity(0.06))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .stroke(Color.white.opacity(0.10), lineWidth: 0.5)
                )
                .fixedSize()
        } else {
            let tint: Color = {
                switch code {
                case "A", "??": return PulsePalette.emerald
                case "D": return PulsePalette.coral
                default: return PulsePalette.amber
                }
            }()

            Text(code)
                .font(NotchTypography.microBadgeMonoStrong)
                .foregroundStyle(tint)
                .frame(width: 18, height: 16)
                .background(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .fill(tint.opacity(0.14))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .stroke(tint.opacity(0.28), lineWidth: 0.5)
                )
                .fixedSize()
        }
    }
}

private struct SplitPaneResizeDivider: View {
    let currentWidth: CGFloat
    let onDragWidth: (CGFloat, Bool) -> Void
    let onResetWidth: () -> Void

    @State private var isHovered = false
    @State private var dragStartWidth: CGFloat? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isActive: Bool {
        isHovered || dragStartWidth != nil
    }

    var body: some View {
        Rectangle()
            .fill(PulsePalette.hairline)
            .frame(width: 1)
            .overlay {
                if isActive {
                    Rectangle()
                        .fill(PulsePalette.sky.opacity(0.6))
                        .frame(width: 2)
                }
            }
            .overlay {
                ZStack {
                    ResizeLeftRightCursorView()
                    Color.clear
                }
                .frame(width: 9)
                .contentShape(Rectangle())
                .onHover { hovering in
                    if reduceMotion {
                        isHovered = hovering
                    } else {
                        withAnimation(.easeOut(duration: 0.12)) {
                            isHovered = hovering
                        }
                    }
                }
                .gesture(
                    DragGesture(minimumDistance: 1, coordinateSpace: .named("diffReviewSplit"))
                        .onChanged { value in
                            if dragStartWidth == nil {
                                dragStartWidth = currentWidth
                            }
                            let start = dragStartWidth ?? currentWidth
                            onDragWidth(start + value.translation.width, false)
                        }
                        .onEnded { value in
                            let start = dragStartWidth ?? currentWidth
                            onDragWidth(start + value.translation.width, true)
                            dragStartWidth = nil
                        }
                )
                .onTapGesture(count: 2) {
                    onResetWidth()
                }
            }
    }
}

private struct ResizeLeftRightCursorView: NSViewRepresentable {
    func makeNSView(context: Context) -> CursorNSView {
        CursorNSView()
    }

    func updateNSView(_ nsView: CursorNSView, context: Context) {
        nsView.window?.invalidateCursorRects(for: nsView)
    }

    final class CursorNSView: NSView {
        override func resetCursorRects() {
            super.resetCursorRects()
            addCursorRect(bounds, cursor: .resizeLeftRight)
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            window?.invalidateCursorRects(for: self)
        }

        override func hitTest(_ point: NSPoint) -> NSView? {
            nil
        }
    }
}
