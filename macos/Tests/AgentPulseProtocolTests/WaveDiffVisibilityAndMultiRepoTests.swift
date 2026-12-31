import Foundation
import XCTest
@testable import AgentPulseNotch

final class WaveDiffVisibilityAndMultiRepoTests: XCTestCase {
    private func makeTempDir(prefix: String = "vigil-track-e") throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: dir)
        }
        return dir
    }

    private func runGitSync(in dir: URL, _ args: [String], isoDate: String? = nil) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = args
        process.currentDirectoryURL = dir
        if let isoDate {
            var env = ProcessInfo.processInfo.environment
            env["GIT_AUTHOR_DATE"] = isoDate
            env["GIT_COMMITTER_DATE"] = isoDate
            process.environment = env
        }
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        try process.run()
        process.waitUntilExit()
        if process.terminationStatus != 0 {
            let output = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            throw NSError(
                domain: "WaveDiffVisibilityAndMultiRepoTests.Git",
                code: Int(process.terminationStatus),
                userInfo: [NSLocalizedDescriptionKey: "git \(args.joined(separator: " ")) failed: \(output)"]
            )
        }
    }

    // MARK: - hasInspectableWaveDiff & isInspectableLocalChangePath

    func testDeletedFilesInNonGitWorkdirHideDiffButton() throws {
        let nonGitWorkdir = try makeTempDir(prefix: "tra-2125-non-git-workdir")
        let changes = [
            FileChangeSummary(path: "变更说明-打车券点位-v3.md", addedLines: 31, removedLines: 0),
            FileChangeSummary(path: "flow_save_input.json", addedLines: 22, removedLines: 0),
        ]

        XCTAssertFalse(FileDiffReader.hasGitAncestor(for: nonGitWorkdir.path))
        XCTAssertFalse(
            FileDiffReader.isInspectableLocalChangePath("变更说明-打车券点位-v3.md", workspaceCwd: nonGitWorkdir.path)
        )
        XCTAssertFalse(
            FileDiffReader.isInspectableLocalChangePath("flow_save_input.json", workspaceCwd: nonGitWorkdir.path)
        )
        XCTAssertFalse(
            FileDiffReader.hasInspectableWaveDiff(workspaceCwd: nonGitWorkdir.path, changes: changes)
        )
        XCTAssertFalse(
            WaveCard.canToggleWaveDiff(
                workspaceCwd: nonGitWorkdir.path,
                changes: changes,
                receipt: DeliveryReceipt(
                    verdict: "read_only",
                    summary: "改 2 数据/文档 · 无需编译验证",
                    mutatedSourceFiles: 0,
                    mutatedNonCodeFiles: 2
                )
            )
        )
    }

    func testExistingStandaloneLocalDocInNonGitDirRemainsInspectable() throws {
        let nonGitWorkdir = try makeTempDir(prefix: "non-git-existing-doc")
        let docURL = nonGitWorkdir.appendingPathComponent("notes.md")
        try "# hello\n".write(to: docURL, atomically: true, encoding: .utf8)

        let changes = [FileChangeSummary(path: "notes.md", addedLines: 1, removedLines: 0)]
        XCTAssertTrue(FileDiffReader.isInspectableLocalChangePath("notes.md", workspaceCwd: nonGitWorkdir.path))
        XCTAssertTrue(FileDiffReader.hasInspectableWaveDiff(workspaceCwd: nonGitWorkdir.path, changes: changes))
    }

    func testDeletedOrCommittedFileInsideGitRepoRemainsInspectable() throws {
        let repoDir = try makeTempDir(prefix: "git-deleted-file")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let nestedDir = repoDir.appendingPathComponent("src/module", isDirectory: true)
        try FileManager.default.createDirectory(at: nestedDir, withIntermediateDirectories: true)
        let deletedPath = "src/module/Legacy.swift"
        let deletedURL = repoDir.appendingPathComponent(deletedPath)
        try "let old = 1\n".write(to: deletedURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "."])
        try runGitSync(in: repoDir, ["commit", "-m", "chore: baseline"])
        try FileManager.default.removeItem(at: deletedURL)

        XCTAssertTrue(FileDiffReader.hasGitAncestor(for: deletedURL.path))
        XCTAssertTrue(FileDiffReader.isInspectableLocalChangePath(deletedPath, workspaceCwd: repoDir.path))
        XCTAssertTrue(
            FileDiffReader.hasInspectableWaveDiff(
                workspaceCwd: repoDir.path,
                changes: [FileChangeSummary(path: deletedPath, addedLines: 0, removedLines: 1)]
            )
        )
    }

    func testRemoteContainerPathsReturnFalse() throws {
        let nonGitWorkdir = try makeTempDir(prefix: "remote-container-test")
        let remotePath = "/workspace/remote/Foo.java"
        XCTAssertFalse(FileDiffReader.isInspectableLocalChangePath(remotePath, workspaceCwd: nonGitWorkdir.path))
        XCTAssertFalse(
            FileDiffReader.hasInspectableWaveDiff(
                workspaceCwd: nonGitWorkdir.path,
                changes: [FileChangeSummary(path: remotePath, addedLines: 10, removedLines: 2)]
            )
        )
    }

    // MARK: - extractReferencedLocalRepoDirs & Multi-Repo Aggregation

    func testExtractReferencedLocalRepoDirsAndAggregateTwoDirtyExternalRepos() async throws {
        let nonGitWorkdir = try makeTempDir(prefix: "tra-2165-workdir")
        let repoA = try makeTempDir(prefix: "train-active-taxi")
        let repoB = try makeTempDir(prefix: "train_mrn_app_orderdetail")

        for (repo, relPath, initial, updated) in [
            (repoA, "active-biz/Service.java", "class Service { int v = 1; }\n", "class Service { int v = 2; }\n"),
            (repoB, "src/OrderDetail.tsx", "export const ok = false;\n", "export const ok = true;\n"),
        ] {
            try runGitSync(in: repo, ["init"])
            try runGitSync(in: repo, ["config", "user.email", "vigil@example.com"])
            try runGitSync(in: repo, ["config", "user.name", "Vigil Test"])
            let fileURL = repo.appendingPathComponent(relPath)
            try FileManager.default.createDirectory(
                at: fileURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try initial.write(to: fileURL, atomically: true, encoding: .utf8)
            try runGitSync(in: repo, ["add", "."])
            try runGitSync(in: repo, ["commit", "-m", "chore: baseline"], isoDate: "2020-01-01T00:00:00Z")
            try updated.write(to: fileURL, atomically: true, encoding: .utf8)
        }

        let commands = [
            "cd \"\(repoA.path)\" && python3 scripts/patch.py",
            "git -C '\(repoB.path)' status && git -C \"\(repoA.path)\" diff --stat",
            "cd \(nonGitWorkdir.path) && ls -la",
            "cd /nonexistent/remote/repo && pwd",
        ]

        let extracted = FileDiffReader.extractReferencedLocalRepoDirs(from: commands)
        XCTAssertEqual(
            extracted,
            [repoA.resolvingSymlinksInPath().path, repoB.resolvingSymlinksInPath().path]
        )

        let fallbackRaw = await FileDiffReader.loadWaveRepoDiffFallback(
            workspaceCwd: nonGitWorkdir.path,
            extraRepoRoots: extracted,
            committedAfterEpochMs: Date().timeIntervalSince1970 * 1000.0
        )
        let fallback = try XCTUnwrap(fallbackRaw)
        let repoAName = repoA.resolvingSymlinksInPath().lastPathComponent
        let repoBName = repoB.resolvingSymlinksInPath().lastPathComponent
        let paths = Set(fallback.files.map(\.relativePath))

        XCTAssertTrue(paths.contains("\(repoAName)/active-biz/Service.java"), "Missing repoA file in \(paths)")
        XCTAssertTrue(paths.contains("\(repoBName)/src/OrderDetail.tsx"), "Missing repoB file in \(paths)")
        XCTAssertTrue(fallback.scopeLabel.contains("多仓库"), "Expected multi-repo scope label, got: \(fallback.scopeLabel)")
    }

    func testReadOnlyCommandOnReferencedRepoHidesDiffButtonWhenNoChanges() throws {
        let nonGitWorkdir = try makeTempDir(prefix: "readonly-workdir")
        let repoDir = try makeTempDir(prefix: "readonly-repo")
        try runGitSync(in: repoDir, ["init"])

        XCTAssertFalse(
            WaveCard.canToggleWaveDiff(
                workspaceCwd: nonGitWorkdir.path,
                changes: [],
                receipt: nil,
                extraRepoRoots: [repoDir.path],
                commands: ["git -C \(repoDir.path) status"]
            )
        )
        XCTAssertTrue(
            WaveCard.canToggleWaveDiff(
                workspaceCwd: nonGitWorkdir.path,
                changes: [],
                receipt: nil,
                extraRepoRoots: [repoDir.path],
                commands: ["cd \(repoDir.path) && python3 patch.py"]
            )
        )
    }

    @MainActor
    func testShowWaveDiffForwardsExtraRepoRootsToAggregatedSnapshot() async throws {
        let nonGitWorkdir = try makeTempDir(prefix: "window-multirepo-workdir")
        let repoA = try makeTempDir(prefix: "window-repo-a")
        let repoB = try makeTempDir(prefix: "window-repo-b")

        for (repo, relPath, initial, updated) in [
            (repoA, "A.swift", "let a = 1\n", "let a = 2\n"),
            (repoB, "B.swift", "let b = 1\n", "let b = 2\n"),
        ] {
            try runGitSync(in: repo, ["init"])
            try runGitSync(in: repo, ["config", "user.email", "vigil@example.com"])
            try runGitSync(in: repo, ["config", "user.name", "Vigil Test"])
            let fileURL = repo.appendingPathComponent(relPath)
            try initial.write(to: fileURL, atomically: true, encoding: .utf8)
            try runGitSync(in: repo, ["add", "."])
            try runGitSync(in: repo, ["commit", "-m", "chore: baseline"], isoDate: "2020-01-01T00:00:00Z")
            try updated.write(to: fileURL, atomically: true, encoding: .utf8)
        }

        let suiteName = "WaveDiffVisibilityAndMultiRepoTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-multirepo-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )
        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        controller.showWaveDiff(
            title: "TRA-2165 多仓库改动",
            agentType: "pi",
            workspaceCwd: nonGitWorkdir.path,
            changes: [],
            waveStartedAt: Date().timeIntervalSince1970 * 1000.0,
            extraRepoRoots: [repoA.path, repoB.path],
            store: store
        )

        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snapshot = try XCTUnwrap(controller.session.snapshot)
        let paths = Set(snapshot.files.map(\.relativePath))
        XCTAssertTrue(paths.contains("\(repoA.lastPathComponent)/A.swift"), "Missing A.swift in \(paths)")
        XCTAssertTrue(paths.contains("\(repoB.lastPathComponent)/B.swift"), "Missing B.swift in \(paths)")
        controller.close()
    }

    func testExtractReferencedLocalRepoDirsSupportsRelativePathsAndLineContinuations() throws {
        let parentDir = try makeTempDir(prefix: "rel-cont-parent")
        let appsDir = parentDir.appendingPathComponent("apps", isDirectory: true)
        let repoB = appsDir.appendingPathComponent("repoB", isDirectory: true)
        let repoC = appsDir.appendingPathComponent("repoC", isDirectory: true)
        try FileManager.default.createDirectory(at: repoB, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: repoC, withIntermediateDirectories: true)
        try runGitSync(in: repoB, ["init"])
        try runGitSync(in: repoC, ["init"])

        let commands = [
            "cd apps/repoB && git status",
            "git \\\n  -C apps/repoC commit -m \"feat\"",
        ]
        let extracted = FileDiffReader.extractReferencedLocalRepoDirs(
            from: commands,
            baseCwd: parentDir.path
        )
        XCTAssertEqual(
            extracted,
            [
                repoB.resolvingSymlinksInPath().path,
                repoC.resolvingSymlinksInPath().path,
            ]
        )
    }

    @MainActor
    func testWaveDiffMergesBothCommittedSubReposWithoutSingleFileShortCircuit() async throws {
        let parentDir = try makeTempDir(prefix: "wave-no-short-circuit")
        let repoA = parentDir.appendingPathComponent("repoA", isDirectory: true)
        let repoB = parentDir.appendingPathComponent("repoB", isDirectory: true)
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let waveStartedAt = nowMs - 120_000.0

        for (repo, fileName, initial, updated, msg) in [
            (repoA, "README.md", "# A v1\n", "# A v2\n", "feat: update A"),
            (repoB, "README.md", "# B v1\n", "# B v2\n", "feat: update B"),
        ] {
            try FileManager.default.createDirectory(at: repo, withIntermediateDirectories: true)
            try runGitSync(in: repo, ["init"])
            try runGitSync(in: repo, ["config", "user.email", "vigil@example.com"])
            try runGitSync(in: repo, ["config", "user.name", "Vigil Test"])
            let fileURL = repo.appendingPathComponent(fileName)
            try initial.write(to: fileURL, atomically: true, encoding: .utf8)
            try runGitSync(in: repo, ["add", "."])
            try runGitSync(in: repo, ["commit", "-m", "chore: base"], isoDate: "2020-01-01T00:00:00Z")
            try updated.write(to: fileURL, atomically: true, encoding: .utf8)
            try runGitSync(in: repo, ["add", "."])
            try runGitSync(in: repo, ["commit", "-m", msg])
        }

        let nonGitDoc = parentDir.appendingPathComponent("reply.md")
        try "# summary\n".write(to: nonGitDoc, atomically: true, encoding: .utf8)

        let suiteName = "WaveDiffVisibilityAndMultiRepoTests.noShortCircuit.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-noshort-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )
        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        // 场景 A：codeChanges 仅含 repoA 的 README.md，合并后仍须包含 repoB/README.md 且物理路径不串
        controller.showWaveDiff(
            title: "双子仓均已提交",
            agentType: "pi",
            workspaceCwd: parentDir.path,
            changes: [FileChangeSummary(path: "repoA/README.md", addedLines: 1, removedLines: 1)],
            waveStartedAt: waveStartedAt,
            store: store
        )
        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        let snapA = try XCTUnwrap(controller.session.snapshot)
        XCTAssertTrue(snapA.isMultiRepo)
        XCTAssertEqual(snapA.repoGroups.count, 2)
        XCTAssertEqual(Set(snapA.files.map(\.relativePath)), ["repoA/README.md", "repoB/README.md"])
        XCTAssertEqual(
            FileDiffReader.canonicalizePath(controller.session.originalPathByDisplayPath["repoA/README.md"] ?? ""),
            FileDiffReader.canonicalizePath(repoA.appendingPathComponent("README.md").path)
        )
        XCTAssertEqual(
            FileDiffReader.canonicalizePath(controller.session.originalPathByDisplayPath["repoB/README.md"] ?? ""),
            FileDiffReader.canonicalizePath(repoB.appendingPathComponent("README.md").path)
        )

        // 场景 B：codeChanges 仅含非 Git 文件 reply.md，合并后仍须同时包含 repoA 与 repoB 提交 diff
        controller.showWaveDiff(
            title: "仅非 Git 文档改动",
            agentType: "pi",
            workspaceCwd: parentDir.path,
            changes: [FileChangeSummary(path: "reply.md", addedLines: 1, removedLines: 0)],
            waveStartedAt: waveStartedAt,
            store: store
        )
        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        let snapB = try XCTUnwrap(controller.session.snapshot)
        let pathsB = Set(snapB.files.map(\.relativePath))
        XCTAssertTrue(pathsB.contains("repoA/README.md"), "Missing repoA/README.md in \(pathsB)")
        XCTAssertTrue(pathsB.contains("repoB/README.md"), "Missing repoB/README.md in \(pathsB)")
        XCTAssertTrue(pathsB.contains(where: { $0.hasSuffix("reply.md") }), "Missing reply.md in \(pathsB)")
        controller.close()
    }

    @MainActor
    func testWaveDiffMixedDirtyPrimaryRepoAndCommittedExtraRepoKeepsBoth() async throws {
        let repoA = try makeTempDir(prefix: "mixed-primary-a")
        let repoB = try makeTempDir(prefix: "mixed-extra-b")
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let waveStartedAt = nowMs - 120_000.0

        for (repo, fileName, initial) in [
            (repoA, "Primary.swift", "let a = 1\n"),
            (repoB, "Extra.swift", "let b = 1\n"),
        ] {
            try runGitSync(in: repo, ["init"])
            try runGitSync(in: repo, ["config", "user.email", "vigil@example.com"])
            try runGitSync(in: repo, ["config", "user.name", "Vigil Test"])
            try initial.write(to: repo.appendingPathComponent(fileName), atomically: true, encoding: .utf8)
            try runGitSync(in: repo, ["add", "."])
            try runGitSync(in: repo, ["commit", "-m", "base"], isoDate: "2020-01-01T00:00:00Z")
        }

        // repoA 为未提交脏改动，repoB 为本轮新提交
        try "let a = 2\n".write(to: repoA.appendingPathComponent("Primary.swift"), atomically: true, encoding: .utf8)
        try "let b = 2\n".write(to: repoB.appendingPathComponent("Extra.swift"), atomically: true, encoding: .utf8)
        try runGitSync(in: repoB, ["add", "Extra.swift"])
        try runGitSync(in: repoB, ["commit", "-m", "feat: commit B"])

        let rawFallback = await FileDiffReader.loadWaveRepoDiffFallback(
            workspaceCwd: repoA.path,
            extraRepoRoots: [repoB.path],
            committedAfterEpochMs: waveStartedAt
        )
        let fallback = try XCTUnwrap(rawFallback)
        let repoAName = repoA.resolvingSymlinksInPath().lastPathComponent
        let repoBName = repoB.resolvingSymlinksInPath().lastPathComponent
        XCTAssertEqual(fallback.repoGroups.count, 2)
        XCTAssertEqual(
            Set(fallback.files.map(\.relativePath)),
            ["\(repoAName)/Primary.swift", "\(repoBName)/Extra.swift"]
        )
    }

    // MARK: - TRA-2149 Regression: Read-Only External Repo Must Not Expose Empty Diff Button

    func testDeletedNonGitFileWithReadOnlyExternalRepoHidesDiffButton() throws {
        let nonGitWorkdir = try makeTempDir(prefix: "tra-2149-non-git-workdir")
        let externalRepo = try makeTempDir(prefix: "tra-2149-readonly-repo")
        try runGitSync(in: externalRepo, ["init"])
        try runGitSync(in: externalRepo, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: externalRepo, ["config", "user.name", "Vigil Test"])
        try "class Demo {}\n".write(to: externalRepo.appendingPathComponent("Demo.swift"), atomically: true, encoding: .utf8)
        try runGitSync(in: externalRepo, ["add", "."])
        try runGitSync(in: externalRepo, ["commit", "-m", "chore: baseline"])

        let changes = [
            FileChangeSummary(path: "save.json", addedLines: 15, removedLines: 0),
            FileChangeSummary(path: "plan-edited.xml", addedLines: 40, removedLines: 12),
        ]
        let receipt = DeliveryReceipt(
            verdict: "read_only",
            summary: "改 1 数据/文档 · 无需编译验证",
            mutatedSourceFiles: 0,
            mutatedNonCodeFiles: 1
        )
        let commands = ["修改 save.json (+15/-0)", "修改代码"]

        XCTAssertFalse(
            WaveCard.canToggleWaveDiff(
                workspaceCwd: nonGitWorkdir.path,
                changes: changes,
                receipt: receipt,
                extraRepoRoots: [externalRepo.path],
                commands: commands
            )
        )
    }

    func testReadOnlyExternalRepoPlusWorkdirPythonScriptDoesNotCrossContaminateDiffButton() throws {
        let nonGitWorkdir = try makeTempDir(prefix: "tra-2149-cross-workdir")
        let repoA = try makeTempDir(prefix: "tra-2149-repo-a")
        try runGitSync(in: repoA, ["init"])

        let commands = [
            "cd \(repoA.path) && rg foo",
            "cd \(nonGitWorkdir.path) && python3 flow_save.py",
        ]

        XCTAssertEqual(
            FileDiffReader.extractReferencedLocalRepoDirs(
                from: commands,
                baseCwd: nonGitWorkdir.path,
                mutatingOnly: true
            ),
            []
        )
        XCTAssertFalse(
            WaveCard.canToggleWaveDiff(
                workspaceCwd: nonGitWorkdir.path,
                changes: [FileChangeSummary(path: "plan-edited.xml", addedLines: 10, removedLines: 2)],
                receipt: nil,
                extraRepoRoots: [repoA.path],
                commands: commands
            )
        )
    }

    func testMutatingExternalRepoCommandRemainsInspectable() throws {
        let nonGitWorkdir = try makeTempDir(prefix: "tra-2149-mutating-workdir")
        let repoA = try makeTempDir(prefix: "tra-2149-mutating-repo-a")
        let repoB = try makeTempDir(prefix: "tra-2149-mutating-repo-b")
        try runGitSync(in: repoA, ["init"])
        try runGitSync(in: repoB, ["init"])

        let commands = [
            "cd \(repoA.path) && python3 patch.py",
            "git -C \(repoB.path) commit -m \"feat\"",
        ]
        let expected = [
            repoA.resolvingSymlinksInPath().path,
            repoB.resolvingSymlinksInPath().path,
        ]
        XCTAssertEqual(
            FileDiffReader.extractReferencedLocalRepoDirs(
                from: commands,
                baseCwd: nonGitWorkdir.path,
                mutatingOnly: true
            ),
            expected
        )
        XCTAssertTrue(
            WaveCard.canToggleWaveDiff(
                workspaceCwd: nonGitWorkdir.path,
                changes: [],
                receipt: nil,
                extraRepoRoots: [repoA.path, repoB.path],
                commands: commands
            )
        )
    }

    func testWorkdirSaveJsonIsEphemeralWhileProjectSaveJsonIsNot() {
        XCTAssertTrue(WaveCodeChangesSection.isTemporaryPath("/tmp-free/task/workdir/save.json"))
        XCTAssertTrue(WaveCodeChangesSection.isTemporaryPath("workdir/save.json"))
        XCTAssertTrue(WaveCodeChangesSection.isTemporaryPath("/var/data/workspace/save.json"))
        XCTAssertFalse(WaveCodeChangesSection.isTemporaryPath("/Users/dev/project/src/save.json"))
    }
}
