import Darwin
import Foundation

// ============================================================================
// DaemonLifecycleManager — Vigil 本地 Daemon 路径定位、探测与生命周期控制
// ----------------------------------------------------------------------------
// 严格遵循 macOS App 并发与进程管理纪律：
// - 所有子进程执行均在后台（Task.detached），绝不在 @MainActor 主线程阻塞 waitUntilExit。
// - 停止 / 重启进程严禁使用 SIGKILL / kill -9，仅使用 SIGTERM 或 launchctl kickstart -k。
// ============================================================================

public struct DaemonInstallationProbe: Equatable, Sendable {
    public let nodePath: String?
    public let cliPath: String?
    public let workingDirectory: String?
    public let launchAgentPlistPath: String
    public let launchAgentInstalled: Bool
    public let launchAgentLoaded: Bool

    public var canManageLocally: Bool { nodePath != nil && cliPath != nil }

    public init(
        nodePath: String?,
        cliPath: String?,
        workingDirectory: String?,
        launchAgentPlistPath: String,
        launchAgentInstalled: Bool,
        launchAgentLoaded: Bool
    ) {
        self.nodePath = nodePath
        self.cliPath = cliPath
        self.workingDirectory = workingDirectory
        self.launchAgentPlistPath = launchAgentPlistPath
        self.launchAgentInstalled = launchAgentInstalled
        self.launchAgentLoaded = launchAgentLoaded
    }
}

public struct DaemonActionResult: Equatable, Sendable {
    public let ok: Bool
    public let message: String

    public init(ok: Bool, message: String) {
        self.ok = ok
        self.message = message
    }
}

public enum DaemonPathResolver {
    public static let lastKnownCliPathDefaultsKey = "vigil.lastKnownCliPath"
    public static let bundledDaemonCliRelativePath = "Contents/Resources/daemon/dist/app/cli.js"
    public static let defaultCommonNodePaths: [String] = [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]

    /// 按优先级定位 `dist/app/cli.js`：
    /// 1. 环境变量 `VIGIL_CLI_PATH`
    /// 2. 环境变量 `VIGIL_REPO_DIR` 或 `AGENT_PULSE_REPO_DIR` + `/dist/app/cli.js`
    /// 3. 从 `bundleURL` 向上最多爬 6 层父目录查找 `<dir>/dist/app/cli.js`（本地开发优先命中实时工作区）
    /// 4. `.app` 内嵌随包 Daemon：`Contents/Resources/daemon/dist/app/cli.js`
    /// 5. `UserDefaults` 持久化键 `"vigil.lastKnownCliPath"`
    /// 6. 已安装的 LaunchAgent plist 中 `ProgramArguments` 里以 `cli.js` 结尾的参数
    public static func resolveCliPath(
        bundleURL: URL = Bundle.main.bundleURL,
        env: [String: String] = ProcessInfo.processInfo.environment,
        plistPath: String = DaemonLifecycleManager.defaultLaunchAgentPlistPath(),
        userDefaults: UserDefaults? = .standard,
        fileManager: FileManager = .default
    ) -> String? {
        // 1. 环境变量 VIGIL_CLI_PATH
        if let rawCliPath = nonEmptyTrimmed(env["VIGIL_CLI_PATH"]) {
            let expanded = (rawCliPath as NSString).expandingTildeInPath
            if isReadableRegularFile(expanded, fileManager: fileManager) {
                return standardizedPath(expanded)
            }
        }

        // 2. 环境变量 VIGIL_REPO_DIR / AGENT_PULSE_REPO_DIR
        for key in ["VIGIL_REPO_DIR", "AGENT_PULSE_REPO_DIR"] {
            if let rawRepoDir = nonEmptyTrimmed(env[key]) {
                let expandedRepo = (rawRepoDir as NSString).expandingTildeInPath
                let candidate = URL(fileURLWithPath: expandedRepo, isDirectory: true)
                    .appendingPathComponent("dist/app/cli.js", isDirectory: false)
                    .path
                if isReadableRegularFile(candidate, fileManager: fileManager) {
                    return standardizedPath(candidate)
                }
            }
        }

        // 3. 从 bundleURL 向上最多爬 6 层父目录（确保本地开发 .build/Vigil.app 优先使用工作区源码产物）
        var currentDir = bundleURL.standardizedFileURL
        for _ in 0...6 {
            let candidate = currentDir
                .appendingPathComponent("dist/app/cli.js", isDirectory: false)
                .path
            if isReadableRegularFile(candidate, fileManager: fileManager) {
                return standardizedPath(candidate)
            }
            let parent = currentDir.deletingLastPathComponent()
            if parent.path == currentDir.path {
                break
            }
            currentDir = parent
        }

        // 4. .app 内嵌随包 Daemon（确保独立版 /Applications/Vigil.app 优先使用自身随包版本，覆盖旧 UserDefaults）
        let bundledCandidate = bundleURL.standardizedFileURL
            .appendingPathComponent(bundledDaemonCliRelativePath, isDirectory: false)
            .path
        if isReadableRegularFile(bundledCandidate, fileManager: fileManager) {
            return standardizedPath(bundledCandidate)
        }

        // 5. UserDefaults 持久化键 "vigil.lastKnownCliPath"
        if let savedCliPath = nonEmptyTrimmed(userDefaults?.string(forKey: lastKnownCliPathDefaultsKey)) {
            if isReadableRegularFile(savedCliPath, fileManager: fileManager) {
                return standardizedPath(savedCliPath)
            }
        }

        // 6. 从已安装的 LaunchAgent plist 解析 ProgramArguments
        if isReadableRegularFile(plistPath, fileManager: fileManager),
           let plistData = fileManager.contents(atPath: plistPath),
           let args = parsePlistProgramArguments(plistData: plistData) {
            for arg in args {
                let trimmed = arg.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.hasSuffix("cli.js"),
                   isReadableRegularFile(trimmed, fileManager: fileManager) {
                    return standardizedPath(trimmed)
                }
            }
        }

        return nil
    }

    /// 按优先级定位可执行 `node`：
    /// 1. 环境变量 `VIGIL_NODE_PATH`
    /// 2. plist 中 `ProgramArguments[0]`
    /// 3. 常见路径列表 `["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]`
    /// 4. 扫描 `env["PATH"]` 下的各目录拼 `/node`
    /// 5. 扫描版本管理器（nvm / fnm / mise / asdf installs，按 semver 倒序）及 `~/.volta/bin/node`、`~/.asdf/shims/node`
    public static func resolveNodePath(
        env: [String: String] = ProcessInfo.processInfo.environment,
        plistPath: String = DaemonLifecycleManager.defaultLaunchAgentPlistPath(),
        commonPaths: [String] = defaultCommonNodePaths,
        homeDir: String = NSHomeDirectory(),
        fileManager: FileManager = .default
    ) -> String? {
        // 1. 环境变量 VIGIL_NODE_PATH
        if let rawNodePath = nonEmptyTrimmed(env["VIGIL_NODE_PATH"]) {
            let expanded = (rawNodePath as NSString).expandingTildeInPath
            if isExecutableRegularFile(expanded, fileManager: fileManager) {
                return standardizedPath(expanded)
            }
        }

        // 2. plist ProgramArguments[0]
        if isReadableRegularFile(plistPath, fileManager: fileManager),
           let plistData = fileManager.contents(atPath: plistPath),
           let args = parsePlistProgramArguments(plistData: plistData),
           let firstArg = nonEmptyTrimmed(args.first) {
            if isExecutableRegularFile(firstArg, fileManager: fileManager) {
                return standardizedPath(firstArg)
            }
        }

        // 3. 常见路径列表
        for candidate in commonPaths {
            if isExecutableRegularFile(candidate, fileManager: fileManager) {
                return standardizedPath(candidate)
            }
        }

        // 4. 扫描 env["PATH"]
        if let rawPath = env["PATH"] {
            for entry in rawPath.split(separator: ":") {
                let dir = String(entry).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !dir.isEmpty else { continue }
                let expandedDir = (dir as NSString).expandingTildeInPath
                let candidate = URL(fileURLWithPath: expandedDir, isDirectory: true)
                    .appendingPathComponent("node", isDirectory: false)
                    .path
                if isExecutableRegularFile(candidate, fileManager: fileManager) {
                    return standardizedPath(candidate)
                }
            }
        }

        // 5. 版本管理器（nvm / fnm / mise / asdf installs / volta / asdf shims）
        let effectiveHome = nonEmptyTrimmed(env["HOME"]) ?? homeDir
        let homeURL = URL(fileURLWithPath: effectiveHome, isDirectory: true)
        let versionedManagers: [(versionsDir: String, nodeSubpath: String)] = [
            (".nvm/versions/node", "bin/node"),
            (".local/share/fnm/node-versions", "installation/bin/node"),
            ("Library/Application Support/fnm/node-versions", "installation/bin/node"),
            (".local/share/mise/installs/node", "bin/node"),
            (".asdf/installs/nodejs", "bin/node"),
        ]

        for manager in versionedManagers {
            let versionsDirURL = homeURL.appendingPathComponent(manager.versionsDir, isDirectory: true)
            if let versionEntries = try? fileManager.contentsOfDirectory(
                at: versionsDirURL,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ) {
                let sortedVersions = versionEntries.sorted { lhs, rhs in
                    compareSemverDescending(lhs.lastPathComponent, rhs.lastPathComponent)
                }
                for versionDir in sortedVersions {
                    let candidate = versionDir
                        .appendingPathComponent(manager.nodeSubpath, isDirectory: false)
                        .path
                    if isExecutableRegularFile(candidate, fileManager: fileManager) {
                        return standardizedPath(candidate)
                    }
                }
            }
        }

        for relativeCandidate in [".volta/bin/node", ".asdf/shims/node"] {
            let candidate = homeURL
                .appendingPathComponent(relativeCandidate, isDirectory: false)
                .path
            if isExecutableRegularFile(candidate, fileManager: fileManager) {
                return standardizedPath(candidate)
            }
        }

        return nil
    }

    /// 纯函数：解析 LaunchAgent plist XML 并提取 `ProgramArguments` 字符串数组。
    public static func parsePlistProgramArguments(plistData: Data) -> [String]? {
        guard let object = try? PropertyListSerialization.propertyList(
            from: plistData,
            options: [],
            format: nil
        ),
            let dict = object as? [String: Any],
            let rawArgs = dict["ProgramArguments"] as? [Any]
        else {
            return nil
        }

        var result: [String] = []
        result.reserveCapacity(rawArgs.count)
        for item in rawArgs {
            guard let str = item as? String else { return nil }
            result.append(str)
        }
        return result.isEmpty ? nil : result
    }

    public static func workingDirectory(forCliPath cliPath: String?) -> String? {
        guard let cliPath = nonEmptyTrimmed(cliPath) else { return nil }
        let cliURL = URL(fileURLWithPath: cliPath).standardizedFileURL
        let appDir = cliURL.deletingLastPathComponent()
        let distDir = appDir.deletingLastPathComponent()
        if appDir.lastPathComponent == "app", distDir.lastPathComponent == "dist" {
            return distDir.deletingLastPathComponent().path
        }
        return appDir.path
    }

    // MARK: - Helpers

    private static func nonEmptyTrimmed(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func isReadableRegularFile(_ path: String, fileManager: FileManager) -> Bool {
        var isDir: ObjCBool = false
        guard fileManager.fileExists(atPath: path, isDirectory: &isDir),
              !isDir.boolValue,
              fileManager.isReadableFile(atPath: path) else {
            return false
        }
        return true
    }

    private static func isExecutableRegularFile(_ path: String, fileManager: FileManager) -> Bool {
        var isDir: ObjCBool = false
        guard fileManager.fileExists(atPath: path, isDirectory: &isDir),
              !isDir.boolValue,
              fileManager.isExecutableFile(atPath: path) else {
            return false
        }
        return true
    }

    private static func standardizedPath(_ path: String) -> String {
        URL(fileURLWithPath: path).standardizedFileURL.path
    }

    private static func compareSemverDescending(_ lhs: String, _ rhs: String) -> Bool {
        let lParts = parseVersionParts(lhs)
        let rParts = parseVersionParts(rhs)
        let count = max(lParts.count, rParts.count)
        for index in 0..<count {
            let lVal = index < lParts.count ? lParts[index] : 0
            let rVal = index < rParts.count ? rParts[index] : 0
            if lVal != rVal {
                return lVal > rVal
            }
        }
        return lhs > rhs
    }

    private static func parseVersionParts(_ raw: String) -> [Int] {
        let stripped = raw.hasPrefix("v") || raw.hasPrefix("V")
            ? String(raw.dropFirst())
            : raw
        return stripped.split(separator: ".").map { Int($0) ?? 0 }
    }
}

public enum DaemonLifecycleManager {
    public static let launchAgentLabel = "com.agentpulse.daemon"

    private static var isRunningUnderXCTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    public static func defaultLaunchAgentPlistPath(homeDir: String = NSHomeDirectory()) -> String {
        URL(fileURLWithPath: homeDir, isDirectory: true)
            .appendingPathComponent("Library/LaunchAgents/\(launchAgentLabel).plist", isDirectory: false)
            .path
    }

    public static func defaultDaemonLogPath(homeDir: String = NSHomeDirectory()) -> String {
        URL(fileURLWithPath: homeDir, isDirectory: true)
            .appendingPathComponent(".agentpulse/logs/daemon.log", isDirectory: false)
            .path
    }

    public static func probe(bundleURL: URL = Bundle.main.bundleURL) -> DaemonInstallationProbe {
        let fileManager = FileManager.default
        let plistPath = defaultLaunchAgentPlistPath()
        let plistInstalled = fileManager.fileExists(atPath: plistPath)
        let cliPath = DaemonPathResolver.resolveCliPath(
            bundleURL: bundleURL,
            plistPath: plistPath,
            fileManager: fileManager
        )
        let nodePath = DaemonPathResolver.resolveNodePath(
            plistPath: plistPath,
            fileManager: fileManager
        )
        let workingDir = DaemonPathResolver.workingDirectory(forCliPath: cliPath)
        let serviceTarget = "gui/\(getuid())/\(launchAgentLabel)"
        let loaded = runLaunchctlSync(arguments: ["print", serviceTarget], timeoutSeconds: 2.0).exitCode == 0

        return DaemonInstallationProbe(
            nodePath: nodePath,
            cliPath: cliPath,
            workingDirectory: workingDir,
            launchAgentPlistPath: plistPath,
            launchAgentInstalled: plistInstalled,
            launchAgentLoaded: loaded
        )
    }

    public static func startDaemon(probe: DaemonInstallationProbe? = nil) async -> DaemonActionResult {
        let resolvedProbe: DaemonInstallationProbe
        if let probe {
            resolvedProbe = probe
        } else {
            resolvedProbe = await Task.detached(priority: .userInitiated) {
                Self.probe()
            }.value
        }

        if resolvedProbe.launchAgentInstalled {
            let domain = "gui/\(getuid())"
            let serviceTarget = "\(domain)/\(launchAgentLabel)"

            var needsBootstrap = !resolvedProbe.launchAgentLoaded
            if !needsBootstrap {
                let kickstartResult = await runProcessAsync(
                    executablePath: "/bin/launchctl",
                    arguments: ["kickstart", "-k", serviceTarget],
                    timeoutSeconds: 6.0
                )
                if kickstartResult.exitCode == 0 {
                    persistLastKnownCliPath(resolvedProbe.cliPath)
                    return DaemonActionResult(ok: true, message: "已通过 LaunchAgent 启动 Vigil 守护进程")
                }
                needsBootstrap = true
            }

            if needsBootstrap {
                let bootstrapResult = await runProcessAsync(
                    executablePath: "/bin/launchctl",
                    arguments: ["bootstrap", domain, resolvedProbe.launchAgentPlistPath],
                    timeoutSeconds: 6.0
                )
                let kickstartResult = await runProcessAsync(
                    executablePath: "/bin/launchctl",
                    arguments: ["kickstart", "-k", serviceTarget],
                    timeoutSeconds: 6.0
                )
                if kickstartResult.exitCode == 0 {
                    persistLastKnownCliPath(resolvedProbe.cliPath)
                    return DaemonActionResult(ok: true, message: "已加载并启动 Vigil LaunchAgent 守护进程")
                }
                let detail = nonEmptyOutput(kickstartResult.stderr, bootstrapResult.stderr) ?? "exit \(kickstartResult.exitCode)"
                return DaemonActionResult(ok: false, message: "LaunchAgent 启动失败：\(detail)")
            }
        }

        guard resolvedProbe.canManageLocally,
              let nodePath = resolvedProbe.nodePath,
              let cliPath = resolvedProbe.cliPath else {
            return DaemonActionResult(ok: false, message: missingPrerequisitesMessage(for: resolvedProbe))
        }

        let spawnResult = await spawnDetachedDaemon(
            nodePath: nodePath,
            cliPath: cliPath,
            workingDirectory: resolvedProbe.workingDirectory
        )
        guard let pid = spawnResult.pid else {
            return DaemonActionResult(
                ok: false,
                message: spawnResult.errorMessage ?? "启动 Vigil 守护进程失败"
            )
        }

        // 等待 450ms 确认进程未在启动瞬间闪退
        try? await Task.sleep(nanoseconds: 450_000_000)

        let stillRunning = await Task.detached(priority: .utility) {
            spawnResult.process?.isRunning ?? (Darwin.kill(pid, 0) == 0 || errno == EPERM)
        }.value

        if !stillRunning {
            let status = spawnResult.process?.terminationStatus ?? 1
            return DaemonActionResult(
                ok: false,
                message: "守护进程启动后立即退出（exit \(status)），请查看 ~/.agentpulse/logs/daemon.log"
            )
        }

        persistLastKnownCliPath(cliPath)
        return DaemonActionResult(ok: true, message: "已在后台启动 Vigil 守护进程（PID \(pid)）")
    }

    public static func restartDaemon(probe: DaemonInstallationProbe? = nil) async -> DaemonActionResult {
        let resolvedProbe: DaemonInstallationProbe
        if let probe {
            resolvedProbe = probe
        } else {
            resolvedProbe = await Task.detached(priority: .userInitiated) {
                Self.probe()
            }.value
        }

        if resolvedProbe.launchAgentInstalled && resolvedProbe.launchAgentLoaded {
            let serviceTarget = "gui/\(getuid())/\(launchAgentLabel)"
            let kickstartResult = await runProcessAsync(
                executablePath: "/bin/launchctl",
                arguments: ["kickstart", "-k", serviceTarget],
                timeoutSeconds: 6.0
            )
            if kickstartResult.exitCode == 0 {
                persistLastKnownCliPath(resolvedProbe.cliPath)
                return DaemonActionResult(ok: true, message: "已重启 Vigil LaunchAgent 守护进程")
            }
            let detail = nonEmptyOutput(kickstartResult.stderr, kickstartResult.stdout) ?? "exit \(kickstartResult.exitCode)"
            return DaemonActionResult(ok: false, message: "重启 LaunchAgent 失败：\(detail)")
        }

        // 优雅停止当前通过 node dist/app/cli.js daemon 启动的守护进程（严禁 SIGKILL / kill -9）
        let stopOk = await gracefullyStopLocalDaemons(timeoutSeconds: 2.5)
        if !stopOk {
            return DaemonActionResult(ok: false, message: "等待旧守护进程优雅退出超时，请稍后重试")
        }

        return await startDaemon(probe: resolvedProbe)
    }

    public static func setLaunchAgentEnabled(
        _ enabled: Bool,
        probe: DaemonInstallationProbe? = nil
    ) async -> DaemonActionResult {
        let resolvedProbe: DaemonInstallationProbe
        if let probe {
            resolvedProbe = probe
        } else {
            resolvedProbe = await Task.detached(priority: .userInitiated) {
                Self.probe()
            }.value
        }

        guard resolvedProbe.canManageLocally,
              let nodePath = resolvedProbe.nodePath,
              let cliPath = resolvedProbe.cliPath else {
            return DaemonActionResult(ok: false, message: missingPrerequisitesMessage(for: resolvedProbe))
        }

        var args = [cliPath, "install-launch-agent"]
        if !enabled {
            args.append("--uninstall")
        }

        let result = await runProcessAsync(
            executablePath: nodePath,
            arguments: args,
            workingDirectory: resolvedProbe.workingDirectory,
            environment: mergedPathEnvironment(forNodePath: nodePath),
            timeoutSeconds: 10.0
        )

        if result.timedOut {
            return DaemonActionResult(
                ok: false,
                message: enabled ? "安装 LaunchAgent 超时（10 秒）" : "卸载 LaunchAgent 超时（10 秒）"
            )
        }

        if result.exitCode == 0 {
            persistLastKnownCliPath(cliPath)
            return DaemonActionResult(
                ok: true,
                message: enabled ? "已开启开机自启（LaunchAgent 已安装）" : "已关闭开机自启（LaunchAgent 已卸载）"
            )
        }

        let detail = nonEmptyOutput(result.stderr, result.stdout) ?? "exit \(result.exitCode)"
        return DaemonActionResult(
            ok: false,
            message: (enabled ? "安装 LaunchAgent 失败：" : "卸载 LaunchAgent 失败：") + detail
        )
    }

    // MARK: - Private process helpers

    private struct ProcessOutput {
        let exitCode: Int32
        let stdout: String
        let stderr: String
        let timedOut: Bool
    }

    private struct SpawnedDaemon {
        let pid: pid_t?
        let process: Process?
        let errorMessage: String?
    }

    private static func missingPrerequisitesMessage(for probe: DaemonInstallationProbe) -> String {
        switch (probe.nodePath, probe.cliPath) {
        case (nil, nil):
            return "未找到 Node.js (>= 22.5，用于内置 node:sqlite) 与 Vigil Daemon（dist/app/cli.js）。请先安装 Node.js >= 22.5（如 brew install node / nvm / fnm / mise），并构建项目或使用完整版 Vigil.app。"
        case (nil, _):
            return "未找到可用的 Node.js (>= 22.5，用于内置 node:sqlite) 运行时，请安装 Node.js >= 22.5（如 brew install node 或通过 nvm / fnm / mise 安装），或设置 VIGIL_NODE_PATH。"
        case (_, nil):
            return "未找到 Vigil Daemon 入口（dist/app/cli.js），请先执行 npm run build 或设置 VIGIL_REPO_DIR。"
        case (.some, .some):
            return "守护进程环境异常，无法本地启动。"
        }
    }

    private static func persistLastKnownCliPath(_ cliPath: String?) {
        guard !isRunningUnderXCTest,
              let cliPath,
              !cliPath.isEmpty else {
            return
        }
        UserDefaults.standard.set(cliPath, forKey: DaemonPathResolver.lastKnownCliPathDefaultsKey)
    }

    private static func mergedPathEnvironment(forNodePath nodePath: String) -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let nodeDir = URL(fileURLWithPath: nodePath).deletingLastPathComponent().path
        let existingEntries = (env["PATH"] ?? "")
            .split(separator: ":")
            .map(String.init)
            .filter { !$0.isEmpty }
        let baselineEntries = [nodeDir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]

        var seen = Set<String>()
        var combined: [String] = []
        for entry in baselineEntries + existingEntries where seen.insert(entry).inserted {
            combined.append(entry)
        }
        env["PATH"] = combined.joined(separator: ":")
        return env
    }

    private static func spawnDetachedDaemon(
        nodePath: String,
        cliPath: String,
        workingDirectory: String?
    ) async -> SpawnedDaemon {
        await Task.detached(priority: .userInitiated) {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: nodePath)
            process.arguments = [cliPath, "daemon", "--llm", "auto"]
            if let workingDirectory, !workingDirectory.isEmpty {
                process.currentDirectoryURL = URL(fileURLWithPath: workingDirectory, isDirectory: true)
            }
            process.environment = mergedPathEnvironment(forNodePath: nodePath)
            process.standardInput = FileHandle.nullDevice

            // 绑定空 terminationHandler 以便进程退出后 Foundation 自动回收，不留僵尸进程
            process.terminationHandler = { _ in }

            let logHandle = openDaemonLogHandleForAppending()
            process.standardOutput = logHandle ?? FileHandle.nullDevice
            process.standardError = logHandle ?? FileHandle.nullDevice

            do {
                try process.run()
                let pid = process.processIdentifier
                return SpawnedDaemon(pid: pid, process: process, errorMessage: nil)
            } catch {
                return SpawnedDaemon(
                    pid: nil,
                    process: nil,
                    errorMessage: "无法拉起守护进程：\(error.localizedDescription)"
                )
            }
        }.value
    }

    private static func openDaemonLogHandleForAppending() -> FileHandle? {
        let logPath = defaultDaemonLogPath()
        let logURL = URL(fileURLWithPath: logPath, isDirectory: false)
        let dirURL = logURL.deletingLastPathComponent()
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
            if !fm.fileExists(atPath: logPath) {
                fm.createFile(atPath: logPath, contents: Data(), attributes: nil)
            }
            let handle = try FileHandle(forWritingTo: logURL)
            try handle.seekToEnd()
            return handle
        } catch {
            return nil
        }
    }

    private static func gracefullyStopLocalDaemons(timeoutSeconds: TimeInterval) async -> Bool {
        let pgrepResult = await runProcessAsync(
            executablePath: "/usr/bin/pgrep",
            arguments: ["-f", "dist/app/cli.js daemon"],
            timeoutSeconds: 2.0
        )

        let selfPid = ProcessInfo.processInfo.processIdentifier
        let pids: [pid_t] = pgrepResult.stdout
            .split(whereSeparator: \.isNewline)
            .compactMap { pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            .filter { $0 > 0 && $0 != selfPid }

        guard !pids.isEmpty else {
            return true
        }

        for pid in pids {
            Darwin.kill(pid, SIGTERM)
        }

        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            let remaining = pids.filter { isProcessAlive($0) }
            if remaining.isEmpty {
                return true
            }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }

        return pids.allSatisfy { !isProcessAlive($0) }
    }

    private static func isProcessAlive(_ pid: pid_t) -> Bool {
        if Darwin.kill(pid, 0) == 0 {
            return true
        }
        return errno == EPERM
    }

    private static func runProcessAsync(
        executablePath: String,
        arguments: [String],
        workingDirectory: String? = nil,
        environment: [String: String]? = nil,
        timeoutSeconds: TimeInterval
    ) async -> ProcessOutput {
        await Task.detached(priority: .userInitiated) {
            runProcessSync(
                executablePath: executablePath,
                arguments: arguments,
                workingDirectory: workingDirectory,
                environment: environment,
                timeoutSeconds: timeoutSeconds
            )
        }.value
    }

    private static func runLaunchctlSync(arguments: [String], timeoutSeconds: TimeInterval) -> ProcessOutput {
        runProcessSync(
            executablePath: "/bin/launchctl",
            arguments: arguments,
            timeoutSeconds: timeoutSeconds
        )
    }

    private static func runProcessSync(
        executablePath: String,
        arguments: [String],
        workingDirectory: String? = nil,
        environment: [String: String]? = nil,
        timeoutSeconds: TimeInterval
    ) -> ProcessOutput {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executablePath)
        process.arguments = arguments
        if let workingDirectory, !workingDirectory.isEmpty {
            process.currentDirectoryURL = URL(fileURLWithPath: workingDirectory, isDirectory: true)
        }
        if let environment {
            process.environment = environment
        }
        process.standardInput = FileHandle.nullDevice

        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe

        let lock = NSLock()
        var stdoutData = Data()
        var stderrData = Data()
        var didTimeout = false

        let ioGroup = DispatchGroup()
        ioGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            let data = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
            lock.lock()
            stdoutData = data
            lock.unlock()
            ioGroup.leave()
        }

        ioGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            let data = stderrPipe.fileHandleForReading.readDataToEndOfFile()
            lock.lock()
            stderrData = data
            lock.unlock()
            ioGroup.leave()
        }

        let exitSem = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in
            exitSem.signal()
        }

        do {
            try process.run()
        } catch {
            try? stdoutPipe.fileHandleForWriting.close()
            try? stderrPipe.fileHandleForWriting.close()
            return ProcessOutput(exitCode: -1, stdout: "", stderr: error.localizedDescription, timedOut: false)
        }

        let waitResult = exitSem.wait(timeout: .now() + timeoutSeconds)
        if waitResult == .timedOut {
            didTimeout = true
            process.terminate()
            _ = exitSem.wait(timeout: .now() + 0.5)
        }

        _ = ioGroup.wait(timeout: .now() + 0.5)

        lock.lock()
        let outStr = String(data: stdoutData, encoding: .utf8) ?? ""
        let errStr = String(data: stderrData, encoding: .utf8) ?? ""
        lock.unlock()

        return ProcessOutput(
            exitCode: didTimeout ? -1 : process.terminationStatus,
            stdout: outStr,
            stderr: errStr,
            timedOut: didTimeout
        )
    }

    private static func nonEmptyOutput(_ primary: String, _ fallback: String) -> String? {
        for raw in [primary, fallback] {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return String(trimmed.prefix(160))
            }
        }
        return nil
    }
}
