# 影匠 (yingJiang)

> 基于节点图（DAG）的媒体处理流水线编辑器 —— 用连线代替命令行，把 ffmpeg 拼装变成可视化搭建。

影匠是一个桌面端应用（Tauri 2 + React + Rust）。你不再需要记住复杂的 ffmpeg 参数，
而是把「源 → 处理 → 输出」拖成一张节点图，由编译器自动生成并调度 ffmpeg 命令。

---

## ✨ 功能特性

- **节点图编辑器**：源 / 处理 / 输出皆节点，带类型端口（统一 `media` + `file` 串联）自由连线
- **实时校验**：连线即防环（DFS），入队前 `compileGraph` 编译期 dry-run + 源文件校验
- **完整链路**：画布 → 编译 → 队列 → 运行 → 进度 → 产出文件 全闭环
- **预设系统**：内置 12 套预设；用户预设存于 `config/presets/*.yjgraph`，支持导入导出
- **文件拖放**：从系统直接拖入媒体文件即建节点（原生拖放链路）
- **迭代 / 匹配源**：`iterator.source` 批量占位符、`iterator.match` 按文件名分组多路匹配
- **自定义节点**：表单式自定义节点，存为 `config/custom_nodes/<id>.json`，启动注入 `NODE_DEFS`
- **硬件加速探测**：运行时实跑编码器 + hwdevice 冒烟，只注入本机真能跑通的加速选项

---

## 🧱 技术栈

| 层 | 技术 |
|----|------|
| 前端 | React 18 · TypeScript 5 · Vite 5 · [@xyflow/react](https://reactflow.dev) v12 |
| 桌面壳 | Tauri 2（`@tauri-apps/api` ^2） |
| 后端 | Rust · `tauri` 2 · `tauri-plugin-dialog` 2 · `tokio` · `serde` |
| 媒体引擎 | ffmpeg（作为资源随包分发，路径运行时解析） |

---

## 🗂️ 架构概览

```
┌─────────────┐   compile.ts    ┌────────────┐   run_graph    ┌──────────────┐
│ React Flow  │ ──────────────▶ │ FFmpegJob  │ ─────────────▶ │  Rust 调度   │
│  画布节点图  │  Graph→argv     │  (argv 列表) │  (透传 argv)   │  ffmpeg 子进程 │
└─────────────┘                 └────────────┘                └──────────────┘
        │                              │                              │
        │ Inspector 按 def.params       │ 队列调度 = useEffect         │ 进度/日志
        │ 渲染参数表单                   │ + inflight Set               │ 按 job_id 路由
```

- **统一 `media` 端口**：不区分视频/音频/图片，处理节点默认只动画面、声音沿链透传
- **输出形态零声明**：类型由「连了哪些输入 + 输出扩展名」推断，`describeOutput` 为唯一判定源
- **队列调度**：`useEffect` + `inflight Set`，暂停 = 取消运行中 + 停调度

---

## ⌨️ 快捷键

| 快捷键 | 功能 |
|--------|------|
| `Delete` / `Backspace` | 删除选中的节点或连线 |
| `Ctrl` + `A` | 全选画布上的节点与连线（不触发浏览器整页全选） |
| `Ctrl` + `S` | 将当前画布另存为 `.yjgraph`（原生保存对话框） |
| `Ctrl` + `Z` | 撤销上一步节点编辑 |
| `Ctrl` + `Y` / `Ctrl` + `Shift` + `Z` | 恢复（重做） |
| `Ctrl` + `C` | 复制选中的节点（及其之间的连线）到剪贴板 |
| `Ctrl` + `V` | 粘贴，生成新节点（自动偏移并重新映射连线 id，可撤销） |
| `Ctrl` + `D` | 复制选中（复制 + 粘贴一步到位） |
| `F` / `Ctrl` + `0` | 适配视图（fit view，一键归位所有节点） |

> **说明**：当焦点位于输入框（路径、文件名等）时，`Ctrl`+`C` / `V` / `Z` 走浏览器原生的文本复制 / 粘贴 / 撤销，不会误触发节点操作；`F` 在输入框内也不会触发适配视图。

---

## 📁 项目结构

```
yingJiang/
├── src/                     # React 前端（画布 / Inspector / 队列 / 编译）
│   ├── App.tsx
│   ├── compile.ts           # 节点图 → ffmpeg argv
│   └── components/
├── src-tauri/               # Rust 后端
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── capabilities/
│   │   └── default.json     # ⚠️ 含 windows 字段 + core:window:allow-destroy（见下）
│   └── binaries/
│       └── ffmpeg_bin/      # ffmpeg 二进制（gitignore，需自行提供）
├── index.html
├── package.json
└── vite.config.ts
```

---

## 🚀 构建与运行

### 前置条件

- [Rust 工具链](https://www.rust-lang.org/tools/install)（含 `cargo`）
- [Node.js](https://nodejs.org/) ≥ 18 + npm（用于构建前端 `dist/`）
- 将 `ffmpeg` / `ffprobe` 二进制放入 `src-tauri/binaries/ffmpeg_bin/`（不入库，需手动提供）

### 开发模式

```bash
npm install
npm run tauri dev
```

### 发布构建

```bash
npm install
npm run build          # 生成 dist/（cargo build 前必须存在）
cargo build --release  # 产出 src-tauri/target/release/yingjiang.exe
```

> **⚠️ 构建须知**
> 1. `Cargo.toml` 已设 `default = ["custom-protocol"]`，release 构建会把 `dist/` 前端**嵌入 exe**。
>    因此 `cargo build --release` 前必须先 `npm run build` 生成 `dist/`，否则双击 exe 会回退连
>    `localhost:1420` 而报「无法访问此页面」。
> 2. `capabilities/default.json` **必须**保留 `"windows": ["*"]` 与 `"core:window:allow-destroy"`：
>    - 缺 `windows` 字段会导致整份 capability 对任何窗口不生效，表现为主线程 `listen()` 全部失败、
>      Rust 端 `emit` 静默 no-op（事件通道断，进度/日志/拖放全哑）。
>    - 注册了窗口 `onCloseRequested` 后，若未放行 `allow-destroy`，标题栏关闭按钮会失效（只能杀进程）。
>    该问题曾耗时一整天定位，请勿删除这两项。
> 3. `tauri-build` 与 `tauri` 是**独立版本线**（前者封顶 2.6.x，后者 2.11.x），`Cargo.toml` 中写
>    `"2"` 即可，切勿把 `tauri-build` 写成 `^2.11.x`。

---

## 📜 许可证

本项目基于 [GNU General Public License v3.0](LICENSE) 开源，版权 © 2026 highwindmx。

你可以自由使用、修改和分发本项目的代码，但任何衍生作品必须以相同的 GPL-3.0 许可证发布。
