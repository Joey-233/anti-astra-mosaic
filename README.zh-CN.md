# Anti-Astra Mosaic

[![MIT License](https://img.shields.io/badge/License-MIT-22d3ee.svg)](./LICENSE)
[![CI](https://github.com/Joey-233/anti-astra-mosaic/actions/workflows/ci.yml/badge.svg)](https://github.com/Joey-233/anti-astra-mosaic/actions/workflows/ci.yml)
[![Zero Dependencies](https://img.shields.io/badge/Runtime%20Dependencies-0-10b981.svg)](#快速开始)
[![Live Studio](https://img.shields.io/badge/在线体验-GitHub%20Pages-0ea5e9.svg)](https://joey-233.github.io/anti-astra-mosaic/)

**专治 GPT-6.3 Astra 的新一代不可逆马赛克技术** —— MIT 协议、100% 本地离线、零运行时依赖。它从不直接模糊原图，而是先销毁原像素并用全局调色板合成无意义伪图后再打码。

**[在线免安装体验（100% 浏览器本地运行）](https://joey-233.github.io/anti-astra-mosaic/)** · [English README](./README.md) · [威胁模型 SECURITY.md](./SECURITY.md) · [MIT License](./LICENSE)

![Anti-Astra Mosaic Studio Preview](./docs/preview.png)

---

## 为什么传统马赛克会被 AI 看穿

传统的像素化、高斯模糊和“晶格”滤镜只是**在正确先验下可逆的有损编码**。马赛克区域仍然保留了原图的局部颜色均值与网格边界；超分辨率模型、扩散先验以及像 **GPT 6.3 Astra** 这样的多模态推理系统，可以结合字体排版、人脸几何和文档版式知识，从被打码的图片中重建出可读文字或可识别人脸。把马赛克做得更大或更糊，只是降低信噪比，并没有销毁原图信息。

Anti-Astra Mosaic 换了一条路线：**它从不给原图打马赛克**。它先销毁选区原像素，再用“经过隐私扰动的全局调色板 + CSPRNG”生成一张全新的替代图；随后只对这张替代图施加马赛克，并以 100% 硬覆盖写入结果。AI 若“完美去除马赛克”，看到的也只是一张与原始布局无关的假图。

## 三步核心原理

```mermaid
flowchart LR
  S["敏感选区 + safetyExpand"] --> M["1 · 二值局部掩码<br/>仅 0 / 1，无羽化"]
  M --> P["2 · 仅提取全局调色板<br/>5-bit 颜色直方图 → K-Means++<br/>墨水护栏 · 权重与 RGB 抖动"]
  P --> G["3 · generateSurrogate()<br/>{ width, height, palette, mode, rng }<br/>不接收原图像素 · 不接收坐标"]
  G --> O["替代图（反马赛克透视层）"]
  O --> F["仅对替代图打马赛克<br/>像素块 / 三轮 Box Blur / 晶格"]
  F --> H["4 · mask==1 硬覆盖<br/>alpha 255 · 零残影"]
  S -. "像素只被读一次，且只取颜色" .-> P
```

ASCII 视图：

```
 原图 + 选区
      │
      ▼
 ┌─────────────────────┐   只读取颜色集合（彻底丢弃 x,y）
 │ 掩码内像素颜色集合   │──────────────────────────┐
 └─────────────────────┘                          ▼
                                       ┌──────────────────────────┐
                                       │ 全局量化调色板 + 隐私扰动 │
                                       │ + 防墨水占比护栏          │
                                       └────────────┬─────────────┘
                                                    │ 仅尺寸、调色板、模式、CSPRNG
                                                    ▼
   ┌──────────────────────┐   仅对替代图打码   ┌──────────────────────────┐
   │ 最终成片（可导出）    │◀──────────────────│ generateSurrogate(...)   │
   │ 100% 硬覆盖          │                   │ 反马赛克透视假图层        │
   └──────────────────────┘                   └──────────────────────────┘
```

1. **选区转为二值掩码。** 矩形选区自动向外安全扩边 `safetyExpand` 像素；画笔选区按胶囊/圆盘并集栅格化并增加 `safetyExpand` 半径。掩码只含 `0` 和 `1`，自动裁剪到画布边界，绝不做 alpha 羽化。
2. **只保留经过隐私处理的全局调色板。** 通过 5-bit/通道的全局颜色直方图聚合掩码内颜色，不记录任何坐标；用 K-Means++（核心亦支持 Median Cut）量化成 `K` 个主色。可选的“防文字墨水占比护栏”会把稀疏高对比度前景重采样到不暴露字数的安全权重区间，再施加 CSPRNG 权重扰动与 RGB 色阶抖动。
3. **生成替代图并只对替代图打码。** `generateSurrogate` 的类型签名被刻意收窄为 `{ width, height, palette, mode, rng }`，从架构上无法接触原图像素、掩码或空间特征。提供 `organic`、`decoy-text`、`voronoi`、`entropy` 四种模式；对替代图施加 `pixelate`、三轮可分离 Box Blur（逼近高斯）或 `crystal` 晶格马赛克后，100% 硬覆盖掩码像素。

**反马赛克透视（AI De-Mosaic X-Ray）** 展示的就是马赛克前的替代图层：假设攻击者拥有完美去马赛克模型，他破解出来的也只有这张无语义伪图，而不是原始秘密。

## 功能亮点

- **4 种替代图引擎**：域扭曲多尺度噪声的自然色斑；无语义随机假笔画“伪文字”（干扰 OCR 与多模态文本先验）；Voronoi 随机晶胞；高熵独立采样加局部微团簇。
- **3 种马赛克风格**：像素块、三轮 Box Blur 近似高斯、三角晶格晶体马赛克。全部只作用于替代图，永不触碰原图。
- **防侧信道调色板**：全局 K-Means++ 量化、可调权重隐私扰动（0%–30%）、自动 ±6 RGB 色阶抖动，以及针对白底黑字场景的防墨水占比护栏。
- **100% 硬覆盖**：二值掩码 + 矩形/画笔自动安全扩边；零 alpha 混合，绝不采样未打码边缘像素。
- **专业暗色工作室界面**：矩形/画笔选区、平移缩放、撤销重做、选区胶囊管理、最终成片 / 反马赛克透视 / 左右对比三种视图，以及中英双语实时安全审计卡片。
- **内置示例测试图**：一键用 Canvas 2D 纯前端绘制含模拟隐私文字与色块的虚构文档，无需准备素材即可体验完整流程。
- **Clean-Room 纯净导出**：复制纯净图片、导出 PNG / JPEG / WebP（JPEG/WebP 可调质量）全部通过新建离屏 `<canvas>` 纯像素重绘并 `toBlob` 编码，剥离 EXIF、XMP、内嵌缩略图、ICC/编辑历史及原始文件名。
- **架构级本地离线**：无上传、无遥测、无外部字体/图片/脚本、无网络请求、零运行时依赖（`dependencies` 为空）；每次生成都使用全新的 `crypto.getRandomValues` 随机流，不保存任何种子。

## 快速开始

环境要求：Node.js 20+ 与 npm。项目仅预装 `typescript`、`vite`、`vitest` 三个开发依赖。

```bash
npm install        # 仅安装开发工具；无任何运行时依赖
npm run dev        # 启动 Vite 本地开发服务器（浏览器 UI）
npm run build      # tsc --noEmit && vite build → dist/
npm run preview    # 本地预览生产构建
npx tsc --noEmit   # 严格类型检查
npx vitest run     # 安全与健壮性自动化测试
```

生产构建使用相对资源路径（`base: './'`），`dist/` 可直接部署到任意静态站点或离线内网共享目录。

### 离线 / 沙箱工具链说明

Vite 与 Vitest 通常会启动可选辅助进程（esbuild 原生服务；Windows 下还会执行 `net use` 探测映射盘）。对于禁止派生子进程的受限沙箱环境，可通过 `NODE_OPTIONS="--require=./scripts/offline-toolchain-preload.cjs"` 按需启用内置的 `scripts/offline-toolchain-preload.cjs`：它会探测带管道的子进程是否可用，仅在受限环境中把 Vite 所需的少量 esbuild 接口转交给已安装的 `typescript` 编译器并在本地应答 `net use` 探测。`vite.config.ts` 同时设置 `esbuild: false`、`optimizeDeps.noDiscovery: true` 并自带 TypeScript 转换插件，因此构建不隐式依赖原生压缩器，也不会新增任何运行时依赖。

## 使用步骤

1. 通过“打开图片 / 选择图片”、拖拽文件到窗口，或 `Ctrl+V` 粘贴截图载入图片；解码全部在当前标签页完成。
2. 选择**矩形**（`R`）或**画笔**（`B`）拖拽框选所有敏感区域，留意琥珀色虚线安全扩边轮廓（仅预览，不写入导出图）。用**平移**（`H` 或按住 `空格 + 拖拽`）与鼠标滚轮浏览画布。
3. 选择替代图模式与马赛克风格，调节粒度、主色数 K、权重扰动、安全扩边和防墨水护栏；点击“换一批随机伪图”可用全新 CSPRNG 随机流重跑。
4. 在**最终成片**、**反马赛克透视**、**左右对比**（可拖动中线手柄）之间检查效果；只有最终成片会被导出。
5. 复制纯净图片到剪贴板，或导出 PNG / JPEG / WebP；JPEG/WebP 质量可调。

快捷键：`R` 矩形、`B` 画笔、`H` 平移、`Ctrl+Z` 撤销、`Ctrl+Shift+Z` / `Ctrl+Y` 重做、`Delete` / `Backspace` 删除选中选区、`Esc` 取消选区高亮、`空格 + 拖拽` 临时平移。

> 像素算法不能替代谨慎的操作安全。请务必阅读 [SECURITY.md](./SECURITY.md)，了解已防御与无法单靠像素算法防御的上下文侧信道。

## 项目结构

```
anti-astra-mosaic/
├── index.html                  # 应用入口、标题与内联 favicon
├── vite.config.ts              # Vite + Vitest 配置，零运行时依赖
├── tsconfig.json               # strict TypeScript，ES2022 + DOM
├── src/
│   ├── core/                   # 纯 TypeScript 核心引擎（不依赖 DOM）
│   │   ├── types.ts            # 选区、配置、审计与管线类型
│   │   ├── rng.ts              # WebCrypto CSPRNG 封装
│   │   ├── palette.ts          # 位置盲全局调色板 + 隐私扰动 + 墨水护栏
│   │   ├── surrogate.ts        # 4 种无空间输入替代图生成器
│   │   ├── mosaic.ts           # 仅作用于替代图的像素化 / 模糊 / 晶格
│   │   └── pipeline.ts         # 选区掩码、硬覆盖与审计报告
│   ├── ui/
│   │   ├── app.ts              # 应用外壳、状态、控件、审计、导出操作
│   │   ├── canvasStage.ts      # 画布视图变换、叠加层与指针工具
│   │   ├── export.ts           # Clean-Room Canvas toBlob 导出与剪贴板
│   │   ├── sample.ts           # 内置 Canvas 2D 示例测试图
│   │   ├── i18n.ts             # zh-CN / en 词典与工具函数
│   │   └── styles.css          # 暗色工作室主题
│   └── main.ts                 # 挂载入口
├── tests/security.spec.ts      # 5 组必测安全验证 + 健壮性测试
├── scripts/offline-toolchain-preload.cjs
├── SECURITY.md                 # 正式威胁模型与残余风险
├── README.md / README.zh-CN.md
└── LICENSE                     # MIT（2026 Joey-233 & Anti-Astra Mosaic Contributors）
```

## 自动化测试与验证

`tests/security.spec.ts` 验证：

1. **架构零泄露**：`generateSurrogate` 只接受单个参数对象，编译期负向测试确认不存在原图像素属性；仅凭尺寸与调色板即可生成有效缓冲区，且每种模式连续两次 CSPRNG 输出均不同。
2. **同色板双秘密不可区分**：左右分半图与棋盘格两图具有完全相同的 50/50 黑白比例，走完整管线后，输出与各自原图及两图结构差值的皮尔逊相关系数绝对值均小于 `0.15`。
3. **硬覆盖零残影**：在矩形选区及 `safetyExpand` 扩边内注入红/绿棋盘格标记，掩码区域 100% 覆盖、不出现灰色边缘/alpha 混合、标记位置相关性接近 0，掩码外每个像素逐字节保持不变。
4. **防墨水占比护栏**：构造黑像素约 5% 的白底黑字模拟图，开启护栏后 `inkGuardTriggered === true`，反马赛克透视替代图的深色像素占比进入 15%–45% 安全区间；关闭护栏时保持稀疏占比。
5. **全组合矩阵与健壮性**：遍历 4 种替代图模式 × 3 种马赛克风格 × 矩形/画笔（含贴近画布边缘的越界裁剪）共 24 组，验证无报错、无 NaN、尺寸一致、alpha 恒为 255、掩码外像素不变，并覆盖空选区、纯色像素、极小选区与输入不可变性。

## 开源贡献指南（MIT）

欢迎以 MIT 协议参与贡献：

1. 先提交 Issue 或 Discussion 说明威胁、缺陷或功能建议。
2. Fork 并创建主题分支，保持改动聚焦。
3. 严守红线：不新增运行时依赖；核心与 UI 禁用 `Math.random()` 或固定/持久化种子；不向 `generateSurrogate` 传入原图像素或空间特征；掩码写入不做 alpha 羽化。
4. 在 `tests/security.spec.ts` 中补充或更新测试，并确保 `npx tsc --noEmit`、`npx vitest run`、`npm run build` 全部通过。
5. 提交 Pull Request，并附上简明的威胁/影响说明。

提交贡献即表示你同意以 MIT 协议授权你的贡献。
