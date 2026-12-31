import Foundation
import XCTest

@testable import AgentPulseNotch

final class ShellParserAndMergeDiffTests: XCTestCase {

    // MARK: - Helpers

    private func makeTempDir(prefix: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func runGit(in dir: URL, _ args: [String]) throws {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        p.currentDirectoryURL = dir
        p.arguments = args
        let errPipe = Pipe()
        p.standardError = errPipe
        try p.run()
        p.waitUntilExit()
        if p.terminationStatus != 0 {
            let err = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            XCTFail("git \(args.joined(separator: " ")) failed (\(p.terminationStatus)): \(err)")
        }
    }

    // MARK: - 1. Unified git parser wrappers & --work-tree

    func testUnifiedGitParserHandlesWrappersAndWorkTree() {
        let wrapped = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "env -u GIT_DIR -C /tmp FOO=1 sudo -u dev timeout -k 5 30s rtk git --work-tree=/Users/dev/app -c core.autocrlf=false push origin main",
            fallbackCwd: "/Users/dev/other"
        )
        XCTAssertEqual(wrapped?.repoPath, "/Users/dev/app")
        XCTAssertEqual(wrapped?.actionKind, .push)
        XCTAssertEqual(wrapped?.pushRemote, "origin")
        XCTAssertEqual(wrapped?.pushTargetBranch, "main")

        let spaceWorkTree = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "doas command -p builtin nohup time git --work-tree /Users/dev/wt commit -m 'ok'",
            fallbackCwd: "/Users/dev/other"
        )
        XCTAssertEqual(spaceWorkTree?.repoPath, "/Users/dev/wt")
        XCTAssertEqual(spaceWorkTree?.actionKind, .commit)
    }

    // MARK: - 2. Shell state machine: $HOME, cd flags, cd -, pushd/popd, subshell isolation, quotes, comments

    func testShellStateMachineHandlesHomeCdFlagsCdDashPushdPopdAndSubshellIsolation() {
        let home = NSHomeDirectory()

        // Seeded $HOME + bare cd
        let homeVar = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: #"cd "$HOME/projects/app" && git push origin main"#,
            fallbackCwd: "/tmp/other"
        )
        XCTAssertEqual(homeVar?.repoPath, "\(home)/projects/app")

        let bareCd = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "cd && git push origin main",
            fallbackCwd: "/tmp/other"
        )
        XCTAssertEqual(bareCd?.repoPath, home)

        // cd -P / cd -- / cd -
        let cdFlags = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "cd -P /Users/dev/repoA && cd -- /Users/dev/repoB && cd - && git push origin main",
            fallbackCwd: "/Users/dev/start"
        )
        XCTAssertEqual(cdFlags?.repoPath, "/Users/dev/repoA")

        // pushd / popd
        let pushdPopd = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: "cd /Users/dev/outer && pushd /Users/dev/inner && git add a.swift && popd && git push origin main",
            fallbackCwd: "/Users/dev/fallback"
        )
        XCTAssertEqual(pushdPopd.count, 2)
        XCTAssertEqual(pushdPopd[0].repoPath, "/Users/dev/inner")
        XCTAssertEqual(pushdPopd[0].actionKind, .stageOrWrite)
        XCTAssertEqual(pushdPopd[1].repoPath, "/Users/dev/outer")
        XCTAssertEqual(pushdPopd[1].actionKind, .push)

        // Subshell isolation: `(cd /repoA && git status) && git push` MUST NOT leak `/repoA`
        let subshell = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "(cd /Users/dev/repoA && git status) && git push origin main",
            fallbackCwd: "/Users/dev/repoB"
        )
        XCTAssertEqual(subshell?.repoPath, "/Users/dev/repoB")
        XCTAssertEqual(subshell?.actionKind, .push)
    }

    func testSingleQuotesPreventVarExpansionAndCommentsSingleAmpPipeAmpBackticksWork() {
        let singleQuotedCd = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: #"R=/Users/dev/real; cd '$R' && git push origin main"#,
            fallbackCwd: "/Users/dev/outer"
        )
        XCTAssertTrue(singleQuotedCd.isEmpty, "Single-quoted '$R' must never expand")

        let singleQuotedGitC = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: #"git -C '$HOME/repo' push origin main"#,
            fallbackCwd: "/Users/dev/outer"
        )
        XCTAssertTrue(singleQuotedGitC.isEmpty, "Single-quoted '$HOME/repo' must never expand")

        let commentsAndOps = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: """
            # cd /Users/dev/commented && git push origin bad
            echo "$(echo "a)b")" |& cat & cd /Users/dev/good && git push origin main
            """,
            fallbackCwd: "/Users/dev/outer"
        )
        XCTAssertEqual(commentsAndOps.count, 1)
        XCTAssertEqual(commentsAndOps[0].repoPath, "/Users/dev/good")
        XCTAssertEqual(commentsAndOps[0].pushTargetBranch, "main")

        // Backticks inside $(...) containing `)` must not terminate command substitution early
        let backtickSubst = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: #"echo "$(echo `echo "x)y"`)" && git push origin feat/ok"#,
            fallbackCwd: "/Users/dev/repo"
        )
        XCTAssertEqual(backtickSubst.count, 1)
        XCTAssertEqual(backtickSubst[0].repoPath, "/Users/dev/repo")
    }

    // MARK: - 3. resolveInspectableFileURL allows valid absolute `..` paths

    func testResolveInspectableFileURLAllowsValidAbsoluteDotDotButBlocksSensitiveAndRelativeEscape() {
        let allowed = FileDiffReader.resolveInspectableFileURL(
            cwd: "/Users/me/repoA",
            filePath: "/Users/me/repoA/../repoB/file.swift"
        )
        XCTAssertNotNil(allowed)
        XCTAssertEqual(allowed?.url.path, "/Users/me/repoB/file.swift")

        let blockedAbs = FileDiffReader.resolveInspectableFileURL(
            cwd: "/Users/me/repoA",
            filePath: "/Users/me/repoA/../../../etc/passwd"
        )
        XCTAssertNil(blockedAbs)

        let blockedRel = FileDiffReader.resolveInspectableFileURL(
            cwd: "/Users/me/repoA",
            filePath: "../repoB/file.swift"
        )
        XCTAssertNil(blockedRel)
    }

    // MARK: - 4. Untracked runtime dotfile noise & git merge preview

    func testNoiseUntrackedPathFiltersRuntimeDotfiles() {
        let noisy = [
            ".nvmrc", ".node-version", ".python-version", ".ruby-version",
            ".java-version", ".sdkmanrc", ".tool-versions", ".mise.toml",
            ".DS_Store", "Thumbs.db", ".eslintcache", ".stylelintcache",
            ".tsbuildinfo", "packages/core/tsconfig.tsbuildinfo",
        ]
        for path in noisy {
            XCTAssertTrue(ApprovalGitDiffInspector.isNoiseUntrackedPath(path), "Expected noise: \(path)")
        }
        XCTAssertFalse(ApprovalGitDiffInspector.isNoiseUntrackedPath("Sources/App.swift"))
        XCTAssertFalse(ApprovalGitDiffInspector.isNoiseUntrackedPath("package.json"))
    }

    func testGitMergePreviewsIncomingDiffWithoutDumpingUntrackedNvmrc() async throws {
        let repo = try makeTempDir(prefix: "merge-diff-repo")
        defer { try? FileManager.default.removeItem(at: repo) }

        try runGit(in: repo, ["init", "-b", "main"])
        try runGit(in: repo, ["config", "user.email", "t@example.com"])
        try runGit(in: repo, ["config", "user.name", "Test"])

        try "base\n".write(to: repo.appendingPathComponent("App.swift"), atomically: true, encoding: .utf8)
        try runGit(in: repo, ["add", "App.swift"])
        try runGit(in: repo, ["commit", "-m", "init"])

        try runGit(in: repo, ["checkout", "-b", "feat/incoming"])
        try "incoming change\n".write(to: repo.appendingPathComponent("App.swift"), atomically: true, encoding: .utf8)
        try runGit(in: repo, ["add", "App.swift"])
        try runGit(in: repo, ["commit", "-m", "feat: incoming"])

        try runGit(in: repo, ["checkout", "main"])
        // Unrelated untracked .nvmrc on disk must NOT appear in merge preview
        try "20\n".write(to: repo.appendingPathComponent(".nvmrc"), atomically: true, encoding: .utf8)

        let target = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git merge --ff-only feat/incoming",
                fallbackCwd: repo.path
            )
        )
        XCTAssertEqual(target.actionKind, .merge)
        XCTAssertEqual(target.mergeTargetRef, "feat/incoming")

        let snap = await ApprovalGitDiffInspector.loadRepoChanges(target: target)
        XCTAssertEqual(snap.scopeLabel, "即将合入的分支改动")
        XCTAssertEqual(snap.files.map(\.relativePath), ["App.swift"])
        XCTAssertFalse(snap.files.contains(where: { $0.relativePath == ".nvmrc" }))
        XCTAssertTrue(snap.commitSummary?.contains("feat: incoming") == true)

        // Already up-to-date merge should return empty cleanly without dumping `.nvmrc`
        let selfMerge = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git merge --ff-only HEAD",
                fallbackCwd: repo.path
            )
        )
        let selfSnap = await ApprovalGitDiffInspector.loadRepoChanges(target: selfMerge)
        XCTAssertEqual(selfSnap.scopeLabel, "即将合入的分支改动")
        XCTAssertTrue(selfSnap.files.isEmpty)
    }

    // MARK: - 5. Push diff remote HEAD symbolic-ref, mergeBase == srcSha, and delete refspecs

    func testPushDiffResolvesRemoteHeadReturnsEmptyWhenUpToDateAndIgnoresDeleteRefspec() async throws {
        let remote = try makeTempDir(prefix: "push-head-remote")
        let repo = try makeTempDir(prefix: "push-head-repo")
        defer {
            try? FileManager.default.removeItem(at: remote)
            try? FileManager.default.removeItem(at: repo)
        }

        try runGit(in: remote, ["init", "--bare", "-b", "trunk"])
        try runGit(in: repo, ["init", "-b", "trunk"])
        try runGit(in: repo, ["config", "user.email", "t@example.com"])
        try runGit(in: repo, ["config", "user.name", "Test"])
        try "v1\n".write(to: repo.appendingPathComponent("Trunk.swift"), atomically: true, encoding: .utf8)
        try runGit(in: repo, ["add", "Trunk.swift"])
        try runGit(in: repo, ["commit", "-m", "init trunk"])
        try runGit(in: repo, ["remote", "add", "origin", remote.path])
        try runGit(in: repo, ["push", "-u", "origin", "trunk"])
        try runGit(in: repo, ["remote", "set-head", "origin", "trunk"])

        // New branch already pointing at trunk (mergeBase == srcSha) -> empty, NOT `git show HEAD`
        try runGit(in: repo, ["checkout", "-b", "feat/empty"])
        let emptyPush = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git push origin HEAD:feat/empty",
                fallbackCwd: repo.path
            )
        )
        let emptySnap = await ApprovalGitDiffInspector.loadRepoChanges(target: emptyPush)
        XCTAssertTrue(emptySnap.files.isEmpty, "Already-merged branch must not fall back to git show HEAD")

        // Delete refspec `:old-branch` and `--delete` must NOT map sourceRef to HEAD
        let colonDelete = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git push origin :old-branch",
                fallbackCwd: repo.path
            )
        )
        XCTAssertTrue(colonDelete.isDeletePush)
        XCTAssertNil(colonDelete.pushSourceRef)
        XCTAssertEqual(colonDelete.pushTargetBranch, "old-branch")
        let colonSnap = await ApprovalGitDiffInspector.loadRepoChanges(target: colonDelete)
        XCTAssertTrue(colonSnap.files.isEmpty)

        let flagDelete = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git push --delete origin old-branch",
                fallbackCwd: repo.path
            )
        )
        XCTAssertTrue(flagDelete.isDeletePush)
        XCTAssertNil(flagDelete.pushSourceRef)
    }

    // MARK: - 6. LocalApprovalBriefAnalyzer prose masking & tightened exactHighlight

    func testLocalApprovalBriefAnalyzerMasksProseFlagsAndTightensHighlights() {
        let commitBrief = LocalApprovalBriefAnalyzer.analyze(
            command: #"git commit -m "fix: prevent DROP TABLE and .env leaks""#,
            toolName: "Bash",
            cwd: "/Users/dev/repo"
        )
        XCTAssertNotEqual(commitBrief.riskLevel, .high)
        XCTAssertFalse(commitBrief.factors.contains("破坏性SQL"))
        XCTAssertFalse(commitBrief.factors.contains("敏感路径"))

        let prBrief = LocalApprovalBriefAnalyzer.analyze(
            command: #"gh pr create --title "guard .env" --body "prevent DROP TABLE""#,
            toolName: "Bash",
            cwd: "/Users/dev/repo"
        )
        XCTAssertFalse(prBrief.factors.contains("破坏性SQL"))
        XCTAssertFalse(prBrief.factors.contains("敏感路径"))

        // Real destructive SQL and sensitive file access MUST stay high risk
        let realSql = LocalApprovalBriefAnalyzer.analyze(
            command: #"mysql -e "DROP TABLE users;""#,
            toolName: "Bash",
            cwd: "/Users/dev/repo"
        )
        XCTAssertEqual(realSql.riskLevel, .high)
        XCTAssertTrue(realSql.factors.contains("破坏性SQL"))

        let realEnv = LocalApprovalBriefAnalyzer.analyze(
            command: "cat .env",
            toolName: "Bash",
            cwd: "/Users/dev/repo"
        )
        XCTAssertEqual(realEnv.riskLevel, .high)
        XCTAssertTrue(realEnv.factors.contains("敏感路径"))

        let echoToEnv = LocalApprovalBriefAnalyzer.analyze(
            command: #"echo "SECRET=1" > .env"#,
            toolName: "Bash",
            cwd: "/Users/dev/repo"
        )
        XCTAssertEqual(echoToEnv.riskLevel, .high)
        XCTAssertTrue(echoToEnv.factors.contains("敏感路径"))

        // exactHighlight strips leading ENV=... assignments, wrappers, and trailing benign redirects
        let highlighted = LocalApprovalBriefAnalyzer.analyze(
            command: "FOO=1 BAR=baz env DEBUG=true rtk git push --force origin main 2>/dev/null",
            toolName: "Bash",
            cwd: "/Users/dev/repo"
        )
        XCTAssertTrue(
            highlighted.riskHighlights.contains("git push --force origin main"),
            "Actual highlights: \(highlighted.riskHighlights)"
        )
    }

    // MARK: - 7. Static `for` loop expansion for multi-repo git diff review

    func testExtractInspectableGitReposExpandsRealWorldMultiRepoForPushWithPipeline() {
        let workdir = "/Users/qianyuchen/multica_workspaces/a1b0b60f-bb9d-45aa-9a0f-df2f61ba264e/75f6edb9/workdir"
        let cmd = #"cd /Users/qianyuchen/multica_workspaces/a1b0b60f-bb9d-45aa-9a0f-df2f61ba264e/75f6edb9/workdir && for r in honour galaxy; do (cd $r && echo "=== $r push ===" && git push -q origin HEAD 2>&1 | tail -2; git log --oneline -1); done; echo; echo "=== playbook: deploy command for lane ones97025683 ==="; grep -nE "cargo|deploy|泳道|ones97025683" 操作手册-TRA2150.md | grep -iE "cargo-cli|stack deploy|deploy " | head -4"#

        let targets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: cmd,
            fallbackCwd: "/tmp/fallback"
        )
        XCTAssertEqual(targets.count, 2)
        XCTAssertEqual(targets[0].repoPath, "\(workdir)/honour")
        XCTAssertEqual(targets[0].actionKind, .push)
        XCTAssertTrue(targets[0].includesPush)
        XCTAssertEqual(targets[0].pushRemote, "origin")
        XCTAssertEqual(targets[0].pushSourceRef, "HEAD")

        XCTAssertEqual(targets[1].repoPath, "\(workdir)/galaxy")
        XCTAssertEqual(targets[1].actionKind, .push)
        XCTAssertTrue(targets[1].includesPush)
        XCTAssertEqual(targets[1].pushRemote, "origin")
        XCTAssertEqual(targets[1].pushSourceRef, "HEAD")
    }

    func testExtractInspectableGitReposExpandsInlineDoForLoop() {
        let cmd = #"for repo in repo-a repo-b; do git -C "$repo" push origin main; done"#
        let targets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: cmd,
            fallbackCwd: "/Users/dev/ws"
        )
        XCTAssertEqual(targets.count, 2)
        XCTAssertEqual(targets[0].repoPath, "/Users/dev/ws/repo-a")
        XCTAssertEqual(targets[0].actionKind, .push)
        XCTAssertEqual(targets[0].pushRemote, "origin")
        XCTAssertEqual(targets[0].pushTargetBranch, "main")

        XCTAssertEqual(targets[1].repoPath, "/Users/dev/ws/repo-b")
        XCTAssertEqual(targets[1].actionKind, .push)
        XCTAssertEqual(targets[1].pushRemote, "origin")
        XCTAssertEqual(targets[1].pushTargetBranch, "main")
    }

    func testExtractInspectableGitReposExpandsMultilineForLoopWithCommit() {
        let cmd = """
        for r in a b
        do
          (cd "$r" && git add -A && git commit -m "wip")
        done
        """
        let targets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: cmd,
            fallbackCwd: "/Users/dev/ws"
        )
        XCTAssertEqual(targets.count, 2)
        XCTAssertEqual(targets[0].repoPath, "/Users/dev/ws/a")
        XCTAssertEqual(targets[0].actionKind, .commit)
        XCTAssertTrue(targets[0].includesWorkingTreeAction)
        XCTAssertTrue(targets[0].stagesAll)

        XCTAssertEqual(targets[1].repoPath, "/Users/dev/ws/b")
        XCTAssertEqual(targets[1].actionKind, .commit)
        XCTAssertTrue(targets[1].includesWorkingTreeAction)
        XCTAssertTrue(targets[1].stagesAll)
    }

    func testExtractInspectableGitReposReturnsEmptyForDynamicForLoop() {
        let cmd = #"for r in $(ls); do (cd "$r" && git push); done"#
        let targets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: cmd,
            fallbackCwd: "/Users/dev/ws"
        )
        XCTAssertTrue(targets.isEmpty)
    }
}
