# Vigil · 5 大内置 Coding Agent 形象设计书（最终封板版）

> **状态**：**已封板并实装（7 枚 3D 微缩手办资产：5 品牌 + Claude / Pi 双形态特殊待遇）**  
> **核心原则**：**Vigil 守夜白猫头鹰（`assets/brand/vigil-logo-papercraft.png`）是整个 App 唯一的品牌图腾**；内置的 5 大 Coding Agent 形象**去圆角方框、去动物化、透明底独立立绘**，直接落于 Vigil 暗色面板（`#0B1018` / `#111824`）之上。

---

## 一、设计定稿原则与家族统一规范

1. **统一三维空间与硬件工艺**
   - 全员严格统一在 **~30° 右下 3/4 微俯等轴测视角** + **左上柔光主光 / 暗场轮廓光（Rim Light）** + **统一底边基线（86% 占高、6% 底边距）**。
   - 全员共享隐藏家族语法：**Apple / Teenage Engineering 工业级实体质感外壳 + 内嵌深色视窗 + 独立色系发光双眼**。
2. **5 色 5 材质 5 剪影零撞车**
   - 光学白瓷四芒星灵（Antigravity）× 哑光暖陶土小方怪（Claude）× CNC 白瓷钛银六重编织陀螺（Codex）× 包豪斯三色/黑白拼装积木（Pi）× 无缝纯白薄荷胶囊（WorkBuddy）。
3. **透明抠图与无影规范**
   - 严禁画面自带地面阴影、外发光晕或圆角图标外框（由运行时 `AgentLogoView` 独立绘制动态接地影）；抠图采用外部边界 Flood-Fill + 1px 暗边去溢色，确保内部深黑视窗与编织夹缝 100% 实心不透明。

---

## 二、最终封板 7 枚 IP 资产清单

| Agent | Source ID | 封板形象定位 | 材质与配色基因 | 运行态资源（`macos/Resources/`） | 源图归档（`assets/brand/mascots/`） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Antigravity** | `antigravity` | 四色琉璃「拱形 A」斗篷帽 × 冰透白玻璃小灵 | 紧凑无波浪官方「拱形 A」雾面光学琉璃帽（Google 四色 `#FBBC05`/`#EA4335`/`#34A853`/`#4285F4` 丝滑弥散）+ 冰透月光白光学玻璃圆球（额头承接彩虹折射光）+ 极简深曜石双眸 | `agent_mascot_antigravity.png` | `mascot_antigravity.png` |
| **Claude Code（常态）** | `claude-code` | 呆萌暖陶土小方怪（Clawd 原版） | 哑光暖陶土 `#D97757` + 暖米白 `#F4ECE2` 倒角边 + 温和发光双眸 | `agent_mascot_claude-code.png` | `mascot_claude-code.png` |
| **Claude Code（星芒台灯）** | `claude-code` | 书房星芒小台灯 Clawd（C3 双形态） | 暖陶土四脚小方怪 + 暖米白骨瓷面框 + 顶部内嵌暖琥珀立体星芒灯芯（默认运行态自动点亮，支持设置页手动切换） | `agent_mascot_claude-code_lamp.png` | `mascot_claude-code_lamp.png` |
| **Codex** | `codex` | 单层白瓷钛银六重编织核（X2 旗舰版） | 彻底切除冗余第二层夹层：加厚一体单层立体起伏编织（~80% 厚釉浅白陶瓷 `#F6F8FB` 主导 × ~20% 拉丝五级 CNC 钛银嵌边与厚侧壁 + 亮银钻石切边）+ 编织内隙深嵌哑光深枪灰同心微纹 CNC 机芯底盘 + 框高于屏的平切钛银六角框与深内凹纯平黑屏 + 清透冰蓝双眼 `#8BE4FF` | `agent_mascot_codex.png` | `mascot_codex.png` |
| **Pi（三色默认）** | `pi` | 包豪斯三色积木小怪（P1 V2） | 严格还原 `pi.dev` 官方三色（珊瑚红 `#F09082` 平顶倒 L × 湖海蓝 `#4D9ABF` 阶梯基座 × 暖金黄 `#F1BE58` 竖块）+ 暗钛框亮屏双眼，平底干净落地 | `agent_mascot_pi.png` | `mascot_pi.png` |
| **Pi（黑白变体）** | `pi` | 包豪斯黑白积木小怪（双配色） | 与三色版 100% 同模，纯白陶瓷 `#F4F6F9` × 冷珠灰 `#D9DFE8` 拼块（致敬 `pi.dev` 官方黑白标，支持设置页一键切换） | `agent_mascot_pi_mono.png` | `mascot_pi_mono.png` |
| **WorkBuddy** | `workbuddy` | 薄荷青白圆润搭子机器人 | 保留原版无手臂圆润萌态（无痕抹除肚子正面竖线）：纯白无缝胶囊 `#F0FAF8` + 清透薄荷翡翠 `#00C896` 耳罩/双天线/微笑 `^ ^` 双眸 | `agent_mascot_workbuddy.png` | `mascot_workbuddy.png` |

---

## 三、精准落位与展示位治理规范（克制、到位、不滥用）

遵循 **「3 处高价值 C 位精展 + 4 处冗余噪音瘦身 + 超小态保极简矢量」** 的双轨分层策略（阈值 `AgentLogoView.mascotSizeThreshold = 20pt`）：

### 1. 🌟 3 处「3D 手办主角位」（`size >= 20pt`）
1. **设置页「数据源接入」行左侧**（`SettingsView.swift`，`40×40pt`）：5 位伙伴同框亮相的主展厅；点击 Claude / Pi 手办或身旁轻量标签可实时循环切换双形态皮肤（持久化至 `VigilPreferenceKeys`）。
2. **灵动岛展开态「焦点任务卡头」**（`WaveCardView.swift`，`28×28pt`）：展开面板唯一视觉主角；传入 `isProcessing: wave.isRunning`，Claude 在自动模式下运行中点亮 C3 星芒小台灯、空闲回归呆萌陶土原版。
3. **灵动岛「权限/问答置顶交互卡」**（`InteractionPromptCard.swift`，`26×26pt`）：仅在等待用户拍板确认时置顶出现，一眼传达“哪位搭子正在找你确认”。

### 2. 🧹 冗余小图标瘦身降噪
- **展开卡子任务列表行**（`WaveSubsections.swift`）：移除原 `10pt` Logo，改用极简 `5pt` 品牌色圆点（`AgentBrand.accentColor`）。
- **能效工坊案例历史行**（`HarnessWorkshopView.swift`）：移除原 `12pt` Logo，改用 `5pt` 品牌色圆点。
- **能效工坊预览切换 Tab**（`HarnessWorkshopView.swift`）：移除原 `12pt` 重复图标，保持清爽纯文字胶囊。
- **能效工坊策略开关胶囊**（`HarnessWorkshopView.swift`）：保持 `14pt`（自动命中 `< 20pt` 极简矢量轨）。

### 3. ⚡ 超小态专属守门（`size < 20pt`）
- **灵动岛收起态胶囊**（`CollapsedPillView.swift`，`15pt`）、**完工微展条**（`NotchRootView.swift`，`11pt`）及旧版回落会话卡（`DrawerSharedComponents.swift`，`13pt`）：自动沿用高对比官方矢量/标 + 弹跳动效，确保 32pt 物理刘海内 0.1 秒可辨且绝不发糊。
- **明确不放的位置**：顶部任务 Tab 胶囊栏（保持极简无 Logo 红线）。

---

## 四、工程与渲染红线

- **资产规格**：源图 `1024×1024` 存 `assets/brand/mascots/mascot_<id>.png`（不打入 `.app`）；运行态 `256×256` RGBA 透明底 PNG 存 `macos/Resources/agent_mascot_<id>.png`（44–73KB）。
- **macOS 渲染红线**：严禁 `.blur(...)` 或 `.compositingGroup()`；3D 手办分支不叠加旧圆形 `RadialGradient` 垫底光晕或额外不对称 padding，统一使用 `Image(nsImage:).resizable().interpolation(.high).antialiased(true).aspectRatio(contentMode: .fit)`。
- **构建与签名**：执行 `swift test --package-path macos` 与 `./macos/scripts/build-app.sh debug`（锚定固定开发证书、断言无 `cdhash`），通过 `SIGTERM` 优雅重启 `AgentPulse.app`。
