# 「玉守 (Yushou)」IP 资产标准与流水线手册

> Vigil 全系 Coding Agent 统一采用原创冰种白玉护法兔 **「玉守 (Yushou)」** 形象：全员等权、同模异饰、无多皮肤切换开关。  
> **权威上游官设（制作任何 3D 装扮或 64×64 像素精灵前必读）**：
> - 完整 8 维度 3D 官设拆解书：[`docs/yushou-official-design-bible.md`](../../docs/yushou-official-design-bible.md)
> - 3D 三视图 / 标志件拆解 / 6 态表情母版资产：[`assets/brand/yushou-bible/`](../../assets/brand/yushou-bible/)

---

## 一、IP 视觉铁律（禁止偏离）

1. **玉质素体**：无瑕雪白冰种玉一体梨蛋型（Pear-egg monolith）兔身 + 长垂圆润半透兔耳，素体高光基色 `#F8FAFD`（严禁发黄奶油色或冷灰脏底）。
2. **额心朱砂印**：正中饱满朱砂红玛瑙水滴印 `#D4483B`（除被冬帽檐/头盔半遮的联动构图外不可丢失）。
3. **带眼白水灵笑眼**：必须保留 **3D 感外侧乳白眼白 + 深褐黑瞳 + 双高光点**，搭配粉色小兔鼻与暖玫瑰褐 `ω` 微笑，以及樱花浅腮红（严禁空洞纯黑豆眼或凶眉）。
4. **纯 `#1E222A` 平底、零底座**：3D 母版在纯平 `#1E222A` 暗底上渲染，**零圆盘底座、零地面投影、零外发光光环**（运行态阴影由 `AgentLogoView` 统一绘制）。

---

## 二、双轨交付规范

| 展示场景 | 逻辑尺寸 | 资产规格 | 命名规范（`macos/Resources/`） | 帧率 / 表现 |
| :--- | :--- | :--- | :--- | :--- |
| **设置页手办展示台** | `90×90 pt` | `512×512` RGBA 3D 手办 PNG | `agent_mascot_<slug>.png` | 静态精致手办 + 悬停微浮 |
| **灵动岛主胶囊 / 展开卡** | `30–48 pt` | `512×64` RGBA 水平 8 帧精灵条（单帧 `64×64`） | `agent_pixel_<slug>_work.png`<br>`agent_pixel_<slug>_idle.png` | `work`: **7.5 FPS** 专属动效<br>`idle`: **2.5 FPS** 慢呼吸 + 眨眼 |

> **关键对齐参数**：
> - 3D 抠图统一裁剪框：`(62, 72, 952, 962)` → `512×512` LANCZOS；仅从外边界 Flood-Fill 抠除 `#1E222A`（保护人脸及目镜/墨镜内部暗色像素不被误蚀）。
> - 像素格对齐统一裁剪框：`(36, 14, 988, 966)` → 整数网格 3×3 中值采样 `64×64`，再经 `unify_face_canonical` 强制拉齐五官与腮红。

---

## 三、新增 Agent 15 分钟快速接入流程

### 第 1 步：零阻塞兜底上线（1 分钟）
新接入的 Agent Source 无需等待美术资产即可直接上线：`AgentLogoView` 在未找到专属资源时，会自动回落至通用素体玉守：
- 3D 展示：`agent_mascot_base.png`
- 像素动画：`agent_pixel_base_work.png` / `agent_pixel_base_idle.png`

### 第 2 步：生成专属 3D 母版与抠图（5 分钟）
1. 基于通用素体「玉守」参考图生成 `1024×1024` 专属配饰 3D 稿（保持 3/4 微俯视角、纯 `#1E222A` 背景、零底座）。
2. 运行脚本抠图并安装至 `macos/Resources/`：
   ```bash
   python3 scripts/yushou-mascot/build_yushou_pixels.py \
     --extract-3d \
     --input path/to/<slug>_3d_1024.jpg \
     --slug <slug> \
     --install-dir macos/Resources
   ```

### 第 3 步：生成 64×64 双态像素精灵条（5 分钟）
1. 将 3D 定稿转为 `1024×1024` Hi-Bit 像素母版（透明底或纯黑底对齐，保留顶部留白）。
2. 运行脚本完成 `64×64` 网格对齐、五官拉齐与 8 帧双态动画输出：
   ```bash
   # 单 Agent 快速生成并安装
   python3 scripts/yushou-mascot/build_yushou_pixels.py \
     --build-pixels \
     --input path/to/<slug>_px_1024.png \
     --slug <slug> \
     --install-dir macos/Resources \
     --audit-sheet /tmp/yushou_<slug>_audit.png

   # 全量重建内置 8 位玉守并输出检视表（仓库内已归档权威 64x64 母版）
   python3 scripts/yushou-mascot/build_yushou_pixels.py \
     --build-pixels \
     --masters-dir assets/brand/yushou-px64-masters \
     --install-dir macos/Resources \
     --audit-sheet /tmp/yushou_all_audit.png
   ```
   *(若新 Agent 需要独特道具动画，可在 `build_yushou_pixels.py` 新增 `anim_<slug>` 并注册至 `REGISTRY`；未注册时默认复用 `anim_base` 呼吸眨眼动画。)*

### 第 4 步：核验与构建（4 分钟）
1. 打开 `--audit-sheet` 核对 `F0..F7` 与 `Idle F5` 眨眼无错位、无裁边。
2. 在 `AgentBrand` / 资源映射中确认 `<slug>` 对应 `agent_mascot_<slug>.png` 与 `agent_pixel_<slug>_{work,idle}.png`，执行 `swift test --package-path macos` 验证构建通过。
