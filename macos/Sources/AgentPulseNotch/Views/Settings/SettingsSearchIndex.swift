import SwiftUI

// ============================================================================
// SettingsSearchIndex — 设置窗口 ⌘K 全局检索索引与轻量弹层视图
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)`、`.compositingGroup()`、`LazyVStack` 或 `TimelineView`；
// 2. 所有可读文案 >= 11pt，圆角统一使用 `VigilSettingsRadius`。
// ============================================================================

struct SettingsSearchEntry: Identifiable, Sendable {
    let id: String
    let title: String
    let subtitle: String
    let tab: SettingsTab
    let icon: String
    let keywords: [String]
    let islandDisclosureKey: String?
    let toolsDisclosureKey: String?
    let aboutDisclosureKey: String?
    let dataSourcesSubtab: DataSourcesSubtab?
    let workshopSubtab: HarnessWorkshopSubtab?
    let rulesSubtab: ApprovalRulesSubtab?
    let scrollTargetId: String?

    init(
        id: String,
        title: String,
        subtitle: String,
        tab: SettingsTab,
        icon: String,
        keywords: [String],
        islandDisclosureKey: String? = nil,
        toolsDisclosureKey: String? = nil,
        aboutDisclosureKey: String? = nil,
        dataSourcesSubtab: DataSourcesSubtab? = nil,
        workshopSubtab: HarnessWorkshopSubtab? = nil,
        rulesSubtab: ApprovalRulesSubtab? = nil,
        scrollTargetId: String? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.tab = tab
        self.icon = icon
        self.keywords = keywords
        self.islandDisclosureKey = islandDisclosureKey
        self.toolsDisclosureKey = toolsDisclosureKey
        self.aboutDisclosureKey = aboutDisclosureKey
        self.dataSourcesSubtab = dataSourcesSubtab
        self.workshopSubtab = workshopSubtab
        self.rulesSubtab = rulesSubtab
        self.scrollTargetId = scrollTargetId
    }
}

enum SettingsSearchIndex {
    static let entries: [SettingsSearchEntry] = [
        // Page 1: 灵动岛与提醒
        SettingsSearchEntry(
            id: "island.formFactor",
            title: "停靠位置与形态",
            subtitle: "顶部刘海 / 悬浮胶囊、多屏跟随鼠标、重置位置",
            tab: .islandScreen,
            icon: "macwindow.on.rectangle",
            keywords: ["刘海", "悬浮", "胶囊", "多屏", "显示器", "跟随鼠标", "位置", "notch", "floating"]
        ),
        SettingsSearchEntry(
            id: "island.expandGesture",
            title: "展开与交互方式",
            subtitle: "悬停自动展开、延迟灵敏度、点击外部收起",
            tab: .islandScreen,
            icon: "cursorarrow.click",
            keywords: ["悬停", "点击", "展开", "延迟", "交互", "hover"]
        ),
        SettingsSearchEntry(
            id: "island.soundMaster",
            title: "任务完成提示音与音量",
            subtitle: "全局提醒音效开关与音量滑块",
            tab: .islandScreen,
            icon: "speaker.wave.2",
            keywords: ["提示音", "声音", "音量", "静音", "提醒", "sound", "volume"]
        ),
        SettingsSearchEntry(
            id: "island.topbarRetention",
            title: "顶栏任务显示与留存",
            subtitle: "留存时长、最多显示任务数、全屏自动隐藏、常驻钉住",
            tab: .islandScreen,
            icon: "rectangle.topthird.inset.filled",
            keywords: ["留存", "顶栏", "任务数", "全屏", "钉住", "token", "上下文用量", "清理", "retention"],
            islandDisclosureKey: "topbarRetention"
        ),
        SettingsSearchEntry(
            id: "island.eventSounds",
            title: "细分事件音效与免打扰命令",
            subtitle: "待审批/完成/告警音效、夜间勿扰、命令卡死灵敏度、免打扰列表",
            tab: .islandScreen,
            icon: "bell.slash",
            keywords: ["音效", "勿扰", "锁屏", "免打扰", "卡死", "自动展开", "完成提示", "slo", "quiet"],
            islandDisclosureKey: "eventSounds"
        ),
        SettingsSearchEntry(
            id: "island.opticalEyes",
            title: "光学眼眸外观",
            subtitle: "渲染引擎（扫描线/点阵）、视线跟随、通用兜底原型",
            tab: .islandScreen,
            icon: "eye",
            keywords: ["眼眸", "眼睛", "扫描线", "点阵", "视线", "原型", "optical", "eye", "gaze"],
            islandDisclosureKey: "opticalEyes"
        ),
        SettingsSearchEntry(
            id: "island.remoteNotify",
            title: "离桌远程通知（钉钉 / 系统通知）",
            subtitle: "钉钉互动审批卡片、macOS 系统通知、离开判定阈值",
            tab: .islandScreen,
            icon: "paperplane",
            keywords: ["钉钉", "远程", "通知", "离桌", "锁屏", "审批卡片", "dingtalk", "notify"],
            islandDisclosureKey: "remoteNotify"
        ),

        // Page 2: 防误操作与规则
        SettingsSearchEntry(
            id: "rules.autoGuards",
            title: "高危操作自动拦截",
            subtitle: "危险命令、强推发版、无头 Git、密钥泄露与防绕过保护",
            tab: .rulesAndAudit,
            icon: "checkmark.shield",
            keywords: ["高危", "拦截", "危险命令", "强推", "发版", "密钥", "git", "secret", "guard"],
            rulesSubtab: .autoGuards
        ),
        SettingsSearchEntry(
            id: "rules.customRules",
            title: "自定义审批与代码规则",
            subtitle: "策略规则、代码约束、结束前必检与规则编辑",
            tab: .rulesAndAudit,
            icon: "slider.horizontal.3",
            keywords: ["自定义", "规则", "策略", "代码规则", "结束前必检", "契约", "rule", "policy"],
            rulesSubtab: .customRules
        ),
        SettingsSearchEntry(
            id: "rules.immune",
            title: "运行时防绕过与死循环刹车",
            subtitle: "裁判与提交门禁防绕过、重复报错死循环刹车（支持仅记录观察）",
            tab: .rulesAndAudit,
            icon: "sparkles",
            keywords: ["防绕过", "篡改", "no-verify", "死循环", "重复报错", "免检", "信任", "毕业", "immune"],
            rulesSubtab: .autoGuards,
            scrollTargetId: SettingsNavigationModel.autoGuardImmuneAnchorId
        ),

        // Page 3: AI 工具与运行策略
        SettingsSearchEntry(
            id: "tools.agentFleet",
            title: "Coding Agent 接入",
            subtitle: "Claude Code、Codex、WorkBuddy、Antigravity、Pi、DSH、Copilot",
            tab: .toolsAndRuntime,
            icon: "cpu",
            keywords: ["agent", "claude", "codex", "workbuddy", "antigravity", "pi", "dsh", "copilot", "hook", "接入", "工具"],
            dataSourcesSubtab: .agents
        ),
        SettingsSearchEntry(
            id: "tools.contextPolicy",
            title: "上下文容量与自动整理",
            subtitle: "整理阈值预设、后台工单与本地终端分控",
            tab: .toolsAndRuntime,
            icon: "dial.medium",
            keywords: ["上下文", "整理", "压缩", "阈值", "容量", "compact", "context"],
            dataSourcesSubtab: .agents,
            scrollTargetId: SettingsNavigationModel.contextPolicyAnchorId
        ),
        SettingsSearchEntry(
            id: "tools.cacheKeepalive",
            title: "长对话缓存自动保活",
            subtitle: "闲置续温、冷缓存提醒、电池暂停、保活上限",
            tab: .toolsAndRuntime,
            icon: "flame",
            keywords: ["保活", "缓存", "冷缓存", "续温", "sidecar", "电池", "keepalive", "cache"],
            dataSourcesSubtab: .agents,
            scrollTargetId: SettingsNavigationModel.contextPolicyAnchorId
        ),
        SettingsSearchEntry(
            id: "tools.localHooks",
            title: "本机 Hook 盘点与冲突治理",
            subtitle: "检测外部 Hook 冲突、覆盖顺序与一键治理",
            tab: .toolsAndRuntime,
            icon: "link",
            keywords: ["hook", "冲突", "盘点", "治理", "外部"],
            toolsDisclosureKey: "localHooks",
            dataSourcesSubtab: .agents
        ),
        SettingsSearchEntry(
            id: "tools.autoRetry",
            title: "异常自动重试",
            subtitle: "网络闪断或服务繁忙时自动重试次数上限",
            tab: .toolsAndRuntime,
            icon: "arrow.triangle.2.circlepath",
            keywords: ["重试", "闪断", "网络", "异常", "retry"],
            toolsDisclosureKey: "autoRetry",
            dataSourcesSubtab: .agents
        ),
        SettingsSearchEntry(
            id: "tools.otlpReceiver",
            title: "OTLP 遥测接收端",
            subtitle: "本地 Loopback HTTP OTLP 通用协议接入（端口 4318）",
            tab: .toolsAndRuntime,
            icon: "antenna.radiowaves.left.and.right",
            keywords: ["otlp", "遥测", "4318", "协议", "端口", "telemetry"],
            toolsDisclosureKey: "otlpReceiver",
            dataSourcesSubtab: .agents
        ),
        SettingsSearchEntry(
            id: "tools.externalModels",
            title: "外部 AI 模型",
            subtitle: "API Key、模型路由与用量审计",
            tab: .toolsAndRuntime,
            icon: "network",
            keywords: ["模型", "外部", "api", "llm", "key", "用量"],
            dataSourcesSubtab: .models
        ),

        // Page 4: 审计与成效中心
        SettingsSearchEntry(
            id: "audit.costAndHygiene",
            title: "消耗分析",
            subtitle: "Token 消耗、节省时间与效率趋势",
            tab: .savingsAndCleanup,
            icon: "chart.bar.xaxis",
            keywords: ["消耗", "节省", "省时", "token", "统计", "分析", "cost"],
            workshopSubtab: .costAndHygiene
        ),
        SettingsSearchEntry(
            id: "audit.hygieneAudit",
            title: "换窗、保活与重试审计记录",
            subtitle: "查看自动整理、缓存保活与自动重试历史明细",
            tab: .savingsAndCleanup,
            icon: "clock.arrow.circlepath",
            keywords: ["审计", "换窗", "记录", "保活", "整理", "重试", "history", "audit"],
            workshopSubtab: .hygieneAudit
        ),
        SettingsSearchEntry(
            id: "audit.rulesAndCleanup",
            title: "规则与建议",
            subtitle: "待审建议、生效规则与复盘提炼",
            tab: .savingsAndCleanup,
            icon: "checkmark.seal",
            keywords: ["沉淀", "复盘", "待审", "经验", "规则管理"],
            workshopSubtab: .rulesAndCleanup
        ),
        SettingsSearchEntry(
            id: "audit.localCleanup",
            title: "本机配置清理",
            subtitle: "闲置未用、可转拦截与已归档资产",
            tab: .savingsAndCleanup,
            icon: "tray.and.arrow.down",
            keywords: ["清理", "闲置", "归档", "资产", "cleanup"],
            workshopSubtab: .localCleanup
        ),

        // Page 5: 系统与关于
        SettingsSearchEntry(
            id: "system.accessibility",
            title: "macOS 辅助功能权限",
            subtitle: "焦点窗口感知与一键跳转终端 / IDE",
            tab: .about,
            icon: "lock.shield",
            keywords: ["辅助功能", "权限", "accessibility", "授权"]
        ),
        SettingsSearchEntry(
            id: "system.loginItem",
            title: "开机自动启动",
            subtitle: "登录 macOS 时静默启动 Vigil",
            tab: .about,
            icon: "power",
            keywords: ["开机", "自启", "登录项", "启动", "login"]
        ),
        SettingsSearchEntry(
            id: "system.daemon",
            title: "后台监听服务 (Daemon)",
            subtitle: "查看运行状态、重启或刷新后台服务",
            tab: .about,
            icon: "server.rack",
            keywords: ["后台", "守护", "daemon", "重启", "服务", "launchagent"]
        ),
        SettingsSearchEntry(
            id: "system.updates",
            title: "自动检查更新",
            subtitle: "检测新版本并打开 Sparkle 更新流程",
            tab: .about,
            icon: "arrow.down.circle",
            keywords: ["更新", "版本", "sparkle", "升级", "update"]
        ),
        SettingsSearchEntry(
            id: "system.diagnostics",
            title: "诊断日志与连接排障",
            subtitle: "连接拓扑、Socket 地址、日志目录与脱敏诊断包导出",
            tab: .about,
            icon: "doc.badge.gearshape",
            keywords: ["诊断", "日志", "排障", "socket", "导出", "引导", "演示", "log", "diagnostic"],
            aboutDisclosureKey: "diagnostics"
        ),
        SettingsSearchEntry(
            id: "system.artifacts",
            title: "Vigil 写入的本机文件与清理",
            subtitle: "查看并安全还原已接管的配置文件",
            tab: .about,
            icon: "folder.badge.minus",
            keywords: ["文件", "卸载", "还原", "写入", "cleanup", "uninstall"],
            aboutDisclosureKey: "artifacts"
        ),
        SettingsSearchEntry(
            id: "system.reset",
            title: "恢复默认设置 / 重置",
            subtitle: "将停靠位置、提醒与重试偏好还原为默认推荐值",
            tab: .about,
            icon: "arrow.counterclockwise",
            keywords: ["恢复默认", "重置", "reset", "默认"]
            , aboutDisclosureKey: "reset"
        ),
    ]

    static func search(_ rawQuery: String) -> [SettingsSearchEntry] {
        let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return entries }
        let terms = query
            .lowercased()
            .split { $0.isWhitespace }
            .map(String.init)
        guard !terms.isEmpty else { return entries }

        return entries.compactMap { entry -> (SettingsSearchEntry, Int)? in
            let titleLower = entry.title.lowercased()
            let subtitleLower = entry.subtitle.lowercased()
            let tabLower = entry.tab.title.lowercased()
            let keywordsLower = entry.keywords.map { $0.lowercased() }

            var score = 0
            for term in terms {
                var matched = false
                if titleLower.contains(term) {
                    score += titleLower.hasPrefix(term) ? 10 : 6
                    matched = true
                }
                if keywordsLower.contains(where: { $0.contains(term) }) {
                    score += 4
                    matched = true
                }
                if subtitleLower.contains(term) {
                    score += 2
                    matched = true
                }
                if tabLower.contains(term) {
                    score += 1
                    matched = true
                }
                if !matched {
                    return nil
                }
            }
            return (entry, score)
        }
        .sorted { lhs, rhs in
            if lhs.1 != rhs.1 { return lhs.1 > rhs.1 }
            return lhs.0.id < rhs.0.id
        }
        .map(\.0)
    }

    @MainActor
    static func navigate(to entry: SettingsSearchEntry, using navigation: SettingsNavigationModel) {
        navigation.dismissSearch()
        if let rulesSubtab = entry.rulesSubtab {
            navigation.rulesSubtab = rulesSubtab
        }
        if let dataSourcesSubtab = entry.dataSourcesSubtab {
            navigation.dataSourcesSubtab = dataSourcesSubtab
        }
        if let workshopSubtab = entry.workshopSubtab {
            navigation.workshopSubtab = workshopSubtab
        }
        if let key = entry.islandDisclosureKey {
            navigation.requestIslandDisclosure(key)
        }
        if let key = entry.toolsDisclosureKey {
            navigation.requestToolsDisclosure(key)
        }
        if let key = entry.aboutDisclosureKey {
            navigation.requestAboutDisclosure(key)
        }
        navigation.navigate(
            to: entry.tab,
            workshopSubtab: entry.workshopSubtab,
            scrollToTop: entry.scrollTargetId == nil
        )
        if let targetId = entry.scrollTargetId {
            navigation.requestScroll(to: targetId)
        }
    }
}

struct SettingsSearchOverlayView: View {
    let navigation: SettingsNavigationModel

    @State private var query: String = ""
    @State private var hoveredEntryId: String?
    @FocusState private var isSearchFieldFocused: Bool

    private var results: [SettingsSearchEntry] {
        SettingsSearchIndex.search(query)
    }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.opacity(0.56)
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture {
                    navigation.dismissSearch()
                }

            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    TextField("搜索设置项、功能或关键词…", text: $query)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.pageTitle)
                        .focused($isSearchFieldFocused)
                        .onSubmit {
                            if let first = results.first {
                                SettingsSearchIndex.navigate(to: first, using: navigation)
                            }
                        }

                    if !query.isEmpty {
                        Button {
                            query = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(VigilSettingsTypography.control)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    Text("ESC")
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.06))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(Color.white.opacity(0.10), lineWidth: 1)
                                )
                        )
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 13)

                Rectangle()
                    .fill(VigilSettingsTheme.groupBorder)
                    .frame(height: 1)

                if results.isEmpty {
                    VStack(spacing: 6) {
                        Text("未找到匹配的设置项")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                        Text("试试输入「刘海」「钉钉」「保活」「Hook」「更新」")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                } else {
                    ScrollView(.vertical, showsIndicators: true) {
                        VStack(spacing: 0) {
                            ForEach(Array(results.enumerated()), id: \.element.id) { index, entry in
                                if index > 0 {
                                    Rectangle()
                                        .fill(VigilSettingsTheme.rowDivider)
                                        .frame(height: 1)
                                        .padding(.leading, 44)
                                }
                                searchResultRow(entry)
                            }
                        }
                    }
                    .frame(maxHeight: 360)
                }
            }
            .frame(maxWidth: 540)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .fill(VigilSettingsTheme.popoverBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .stroke(Color.white.opacity(0.14), lineWidth: 1)
            )
            .shadow(color: Color.black.opacity(0.55), radius: 24, x: 0, y: 12)
            .padding(.top, 72)
            .padding(.horizontal, 24)
        }
        .onAppear {
            DispatchQueue.main.async {
                isSearchFieldFocused = true
            }
        }
    }

    private func searchResultRow(_ entry: SettingsSearchEntry) -> some View {
        let isHovered = hoveredEntryId == entry.id

        return Button {
            SettingsSearchIndex.navigate(to: entry, using: navigation)
        } label: {
            HStack(alignment: .center, spacing: 12) {
                Image(systemName: entry.icon)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(isHovered ? PulsePalette.sky : VigilSettingsTheme.rowDescription)
                    .frame(width: 20, alignment: .center)

                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.title)
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.pageTitle)
                        .lineLimit(1)

                    Text(entry.subtitle)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Text(entry.tab.title)
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        Capsule(style: .continuous)
                            .fill(Color.white.opacity(0.06))
                    )
                    .fixedSize()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Color.white.opacity(isHovered ? 0.06 : 0.0))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredEntryId = hovering ? entry.id : (hoveredEntryId == entry.id ? nil : hoveredEntryId)
        }
    }
}
