// 内置节点注册表。新增节点类型：在此登记定义（端口/参数），并在 compile.ts 的
// buildFilter / buildOutput 里补上对应生成逻辑即可。
//
// 端口一律是 "media"（一路媒体，可能含画面/声音）。处理节点默认「只动画面、声音原样透传」，
// 需要单独换声音就多接一个「音频输入」节点到输出节点即可。
//
// subcategory 仅用于左侧面板把「处理」节点再细分组，不影响编译。
import type { NodeDef, Port } from "./graph.ts";

/** 单输入端口（媒体） */
const IN = (label = "输入", multi = false): Port => ({ id: "in", type: "media", label, multi });
/** 单输出端口（媒体） */
const OUT = (label = "输出"): Port => ({ id: "out", type: "media", label });

export const NODE_DEFS: Record<string, NodeDef> = {
  "source.file": {
    type: "source.file",
    title: "文件输入",
    category: "source",
    description: "选择一个本地媒体文件作为源。也可把上游「编码与输出」的输出口接到这里，做串行处理。",
    inputs: [IN("串联输入")],
    outputs: [OUT()],
    params: [{ key: "path", label: "文件路径", type: "path", default: "", required: true }],
  },

  "source.image": {
    type: "source.image",
    title: "图片输入",
    category: "source",
    description: "选择一张本地图片作为源（可用于叠加水幕，或图+音合成视频）",
    inputs: [],
    outputs: [OUT()],
    params: [{ key: "path", label: "图片路径", type: "path", default: "", required: true }],
  },

  "source.audio": {
    type: "source.audio",
    title: "音频输入",
    category: "source",
    description: "选择一个本地音频文件作为源（接到输出节点即可替换/指定音轨）",
    inputs: [],
    outputs: [OUT()],
    params: [{ key: "path", label: "音频路径", type: "path", default: "", required: true }],
  },

  "iterator.source": {
    type: "iterator.source",
    title: "迭代源(多文件)",
    category: "source",
    description:
      "一次选一批文件。加入队列时整张图会按文件数复制成 N 个任务；下游路径/命名里可写 {seq} 自动序号、{name} 文件名、{ext} 扩展名。",
    inputs: [],
    outputs: [OUT()],
    params: [{ key: "files", label: "文件列表", type: "filelist", default: [], required: true }],
  },

  "iterator.match": {
    type: "iterator.match",
    title: "匹配源(同名组合)",
    category: "source",
    description:
      "一次选一批文件（视频/音频/字幕都行），按文件名（去后缀）自动分组。每组=一个任务：视频/图片口接到处理链、音频口接到音频输入；字幕文件用 {sub} 填到字幕节点的「字幕文件路径」参数。适合 视频+字幕、图片+音频 这类组合批处理。",
    inputs: [],
    outputs: [
      { id: "video", type: "media", label: "视频/图片" },
      { id: "audio", type: "media", label: "音频" },
    ],
    params: [
      { key: "files", label: "文件列表", type: "filelist", default: [], required: true, hint: "把同名的视频/音频/字幕都选进来，按文件名自动配对" },
      { key: "videoExt", label: "视频/图片扩展名", type: "text", default: "png,jpg,jpeg,webp,bmp,mp4,mov,mkv,avi,webm,flv,wmv", hint: "逗号分隔，决定哪些文件算视频/图片角色（图片用于合成静止视频）" },
      { key: "audioExt", label: "音频扩展名", type: "text", default: "mp3,wav,aac,m4a,flac,ogg", hint: "逗号分隔，决定哪些文件算音频" },
      { key: "subExt", label: "字幕扩展名", type: "text", default: "srt,ass,vtt", hint: "逗号分隔；匹配到的字幕文件可在字幕节点用 {sub} 引用" },
    ],
  },

  // ── 画面变换 ────────────────────────────────────────────────
  "filter.scale": {
    type: "filter.scale",
    title: "缩放",
    category: "process",
    subcategory: "transform",
    description: "调整画面分辨率，声音原样透传",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      { key: "width", label: "宽", type: "number", default: 1280, min: 1 },
      { key: "height", label: "高", type: "number", default: 720, min: 1, hint: "填 -2 表示按宽等比缩放" },
    ],
  },

  "filter.crop": {
    type: "filter.crop",
    title: "裁剪画面",
    category: "process",
    subcategory: "transform",
    description: "从画面上裁出一块矩形区域",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      { key: "w", label: "宽", type: "number", default: 1280, min: 1 },
      { key: "h", label: "高", type: "number", default: 720, min: 1 },
      { key: "x", label: "左上角 X", type: "number", default: 0, min: 0 },
      { key: "y", label: "左上角 Y", type: "number", default: 0, min: 0 },
    ],
  },

  "filter.rotate": {
    type: "filter.rotate",
    title: "旋转 / 翻转",
    category: "process",
    subcategory: "transform",
    description: "按 90° 步进旋转画面，或做水平/垂直镜像",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "angle",
        label: "旋转角度",
        type: "select",
        default: "0",
        options: [
          { value: "0", label: "不旋转" },
          { value: "90", label: "顺时针 90°" },
          { value: "180", label: "180°" },
          { value: "270", label: "逆时针 90°" },
        ],
      },
      {
        key: "flip",
        label: "镜像翻转",
        type: "select",
        default: "none",
        options: [
          { value: "none", label: "不翻转" },
          { value: "h", label: "水平镜像" },
          { value: "v", label: "垂直镜像" },
        ],
      },
    ],
  },

  "filter.pad": {
    type: "filter.pad",
    title: "画布填充 / 加边",
    category: "process",
    subcategory: "transform",
    description: "放大画布并留出黑边（letterbox），或把画面放到指定位置；声音原样透传",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      { key: "w", label: "画布宽", type: "number", default: 1920, min: 1 },
      { key: "h", label: "画布高", type: "number", default: 1080, min: 1 },
      { key: "x", label: "画面 X", type: "number", default: 0, min: 0, hint: "画面左上角放在画布上的横坐标" },
      { key: "y", label: "画面 Y", type: "number", default: 0, min: 0 },
      { key: "color", label: "背景色", type: "color", default: "#000000" },
    ],
  },

  // ── 片段与节奏 ──────────────────────────────────────────────
  "filter.trim": {
    type: "filter.trim",
    title: "时长剪切",
    category: "process",
    subcategory: "clip",
    description: "截取指定时间段，画面与声音同步裁剪",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      { key: "start", label: "起始时间", type: "time", default: 0, min: 0 },
      { key: "end", label: "结束时间", type: "time", default: 0, min: 0, hint: "填 0 表示一直到结尾" },
    ],
  },

  "filter.speed": {
    type: "filter.speed",
    title: "变速",
    category: "process",
    subcategory: "clip",
    description: "调整播放速度，声音同步变速（不变调）",
    inputs: [IN()],
    outputs: [OUT()],
    params: [{ key: "factor", label: "速度(0.25~4)", type: "number", default: 1, min: 0.25, max: 4, step: 0.05 }],
  },

  "filter.fade": {
    type: "filter.fade",
    title: "淡入淡出",
    category: "process",
    subcategory: "clip",
    description: "画面与声音渐显 / 渐隐，常用于片段头尾转场",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      { key: "fadeIn", label: "淡入(秒)", type: "number", default: 0, min: 0, step: 0.5 },
      { key: "fadeOut", label: "淡出(秒)", type: "number", default: 0, min: 0, step: 0.5 },
    ],
  },

  "filter.reverse": {
    type: "filter.reverse",
    title: "倒放",
    category: "process",
    subcategory: "clip",
    description: "把画面与声音整体倒序播放（需先把整段读入内存，长素材较慢）",
    inputs: [IN()],
    outputs: [OUT()],
    params: [],
  },

  // ── 合成与叠加 ──────────────────────────────────────────────
  "filter.overlay": {
    type: "filter.overlay",
    title: "叠加 / 画中画",
    category: "process",
    subcategory: "compose",
    description: "把图片或另一段视频叠加到主画面上（画中画、图片水印）",
    inputs: [
      { id: "main", type: "media", label: "主画面" },
      { id: "overlay", type: "media", label: "叠加层" },
    ],
    outputs: [OUT()],
    params: [
      {
        key: "pos",
        label: "位置",
        type: "select",
        default: "br",
        options: [
          { value: "tl", label: "左上" },
          { value: "tr", label: "右上" },
          { value: "bl", label: "左下" },
          { value: "br", label: "右下" },
          { value: "center", label: "居中" },
          { value: "custom", label: "自定义坐标" },
        ],
      },
      { key: "margin", label: "边距(px)", type: "number", default: 20, min: 0 },
      { key: "x", label: "X(px)", type: "number", default: 0, min: 0 },
      { key: "y", label: "Y(px)", type: "number", default: 0, min: 0 },
      { key: "scale", label: "叠加层缩放(0=原大,0.3=30%)", type: "number", default: 0, min: 0, max: 1, step: 0.05 },
      { key: "opacity", label: "不透明度(0~1)", type: "number", default: 1, min: 0, max: 1, step: 0.05 },
    ],
  },

  "filter.concat": {
    type: "filter.concat",
    title: "视频拼接",
    category: "process",
    subcategory: "compose",
    description: "把多段视频按连线先后顺序首尾相接（分辨率不同会自动统一到第一段）",
    inputs: [IN("片段(可接多条)", true)],
    outputs: [OUT()],
    params: [],
  },

  "filter.text_watermark": {
    type: "filter.text_watermark",
    title: "文字水印",
    category: "process",
    subcategory: "compose",
    description: "在画面上叠加文字（使用系统字体）",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      { key: "text", label: "文字内容", type: "text", default: "影匠" },
      {
        key: "fontfile",
        label: "字体",
        type: "select",
        default: "C:/Windows/Fonts/msyh.ttf",
        options: [
          { value: "C:/Windows/Fonts/msyh.ttf", label: "微软雅黑" },
          { value: "C:/Windows/Fonts/msyhbd.ttf", label: "微软雅黑(粗)" },
          { value: "C:/Windows/Fonts/simhei.ttf", label: "黑体" },
          { value: "C:/Windows/Fonts/simsun.ttc", label: "宋体" },
          { value: "C:/Windows/Fonts/STKAITI.TTF", label: "华文楷体" },
          { value: "C:/Windows/Fonts/STXINGKA.TTF", label: "华文行楷" },
          { value: "C:/Windows/Fonts/arial.ttf", label: "Arial" },
          { value: "C:/Windows/Fonts/ariali.ttf", label: "Arial 斜体" },
          { value: "C:/Windows/Fonts/times.ttf", label: "Times New Roman" },
          { value: "C:/Windows/Fonts/timesi.ttf", label: "Times 斜体" },
        ],
      },
      { key: "fontsize", label: "字号", type: "number", default: 36, min: 1 },
      { key: "fontcolor", label: "颜色", type: "color", default: "#ffffff" },
      { key: "bold", label: "粗体", type: "bool", default: false, hint: "描边模拟加粗，对所有字体生效" },
      { key: "italic", label: "斜体", type: "bool", default: false, hint: "仅英文字体(Arial/Times)生效；中文字体无斜体变体，开了也不倾斜" },
      { key: "alpha", label: "不透明度(0~1)", type: "number", default: 1, min: 0, max: 1, step: 0.05 },
      {
        key: "pos",
        label: "位置",
        type: "select",
        default: "br",
        options: [
          { value: "tl", label: "左上" },
          { value: "tr", label: "右上" },
          { value: "bl", label: "左下" },
          { value: "br", label: "右下" },
          { value: "center", label: "居中" },
        ],
      },
      { key: "margin", label: "边距(px)", type: "number", default: 20, min: 0 },
    ],
  },

  "filter.mask": {
    type: "filter.mask",
    title: "遮罩水印",
    category: "process",
    subcategory: "compose",
    description: "遮住画面上的一块矩形区域（台标、原水印），可选修复填充/模糊/纯色",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "mode",
        label: "遮罩方式",
        type: "select",
        default: "delogo",
        options: [
          { value: "delogo", label: "邻域修复(delogo)" },
          { value: "blur", label: "马赛克/模糊" },
          { value: "solid", label: "纯色色块" },
        ],
      },
      { key: "x", label: "X", type: "number", default: 0, min: 0 },
      { key: "y", label: "Y", type: "number", default: 0, min: 0 },
      { key: "w", label: "宽", type: "number", default: 100, min: 1 },
      { key: "h", label: "高", type: "number", default: 40, min: 1 },
      { key: "strength", label: "模糊强度", type: "number", default: 12, min: 1, max: 60, hint: "仅「马赛克/模糊」生效" },
      { key: "color", label: "色块颜色", type: "color", default: "#000000", hint: "仅「纯色色块」生效" },
    ],
  },

  "filter.subtitle": {
    type: "filter.subtitle",
    title: "字幕",
    category: "process",
    subcategory: "compose",
    description: "把 .srt / .ass 字幕接入输出。硬烧录=永久烙进画面；软字幕=保留为可切换的字幕轨。",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "mode",
        label: "模式",
        type: "select",
        default: "burn",
        options: [
          { value: "burn", label: "硬烧录（烙进画面）" },
          { value: "soft", label: "软字幕（保留字幕轨）" },
        ],
        hint: "软字幕不会改画面，导出后播放器可开关字幕",
      },
      { key: "file", label: "字幕文件路径", type: "path", default: "" },
      { key: "fontsize", label: "字号", type: "number", default: 28, min: 1, hint: "仅硬烧录生效" },
      { key: "fontcolor", label: "颜色", type: "color", default: "#ffffff", hint: "仅硬烧录生效" },
      { key: "margin", label: "底部边距(px)", type: "number", default: 20, min: 0, hint: "仅硬烧录生效" },
    ],
  },

  // ── 音频处理 ────────────────────────────────────────────────
  "filter.volume": {
    type: "filter.volume",
    title: "音量处理",
    category: "process",
    subcategory: "audio",
    description: "调整音量（增益 / 淡入淡出）、响度归一化或降噪，画面原样透传",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "mode",
        label: "模式",
        type: "select",
        default: "gain",
        options: [
          { value: "gain", label: "增益 / 淡入淡出" },
          { value: "loudnorm", label: "响度归一化" },
          { value: "denoise", label: "降噪 (afftdn)" },
        ],
      },
      { key: "gain", label: "增益(dB)", type: "number", default: 0, min: -60, max: 30, step: 1, hint: "仅「增益」模式生效" },
      { key: "fadeIn", label: "淡入(秒)", type: "number", default: 0, min: 0, step: 0.5, hint: "仅「增益」模式生效" },
      { key: "fadeOut", label: "淡出(秒)", type: "number", default: 0, min: 0, step: 0.5, hint: "仅「增益」模式生效" },
    ],
  },

  "filter.amix": {
    type: "filter.amix",
    title: "混音",
    category: "process",
    subcategory: "audio",
    description: "把多路声音混成一路；第一路的画面会原样透传（常用于给视频配背景音乐）",
    inputs: [IN("音源(可接多条)", true)],
    outputs: [OUT()],
    params: [
      {
        key: "duration",
        label: "时长基准",
        type: "select",
        default: "first",
        options: [
          { value: "first", label: "第一路" },
          { value: "longest", label: "最长" },
          { value: "shortest", label: "最短" },
        ],
      },
      { key: "normalize", label: "音量归一化", type: "bool", default: true },
    ],
  },

  // ── 画质调色 ────────────────────────────────────────────────
  "filter.eq": {
    type: "filter.eq",
    title: "调色 / 风格",
    category: "process",
    subcategory: "quality",
    description: "调整亮度 / 对比度 / 饱和度 / 色相，统一多段素材色调",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      { key: "brightness", label: "亮度(-1~1)", type: "number", default: 0, min: -1, max: 1, step: 0.05 },
      { key: "contrast", label: "对比度(-2~2)", type: "number", default: 1, min: -2, max: 2, step: 0.05 },
      { key: "saturation", label: "饱和度(-2~2)", type: "number", default: 1, min: -2, max: 2, step: 0.05 },
      { key: "hue", label: "色相(度)", type: "number", default: 0, min: 0, max: 360, step: 1 },
    ],
  },

  "filter.deinterlace": {
    type: "filter.deinterlace",
    title: "去隔行 / 降噪",
    category: "process",
    subcategory: "quality",
    description: "把隔行扫描素材（老录像、监护仪）转为逐行；可选空间降噪",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "deint",
        label: "去隔行",
        type: "select",
        default: "yadif",
        options: [
          { value: "none", label: "不去隔行" },
          { value: "yadif", label: "Yadif（推荐）" },
          { value: "bwdif", label: "BWDif（更慢更准）" },
        ],
      },
      {
        key: "denoise",
        label: "降噪",
        type: "select",
        default: "none",
        options: [
          { value: "none", label: "不降噪" },
          { value: "hqdn3d", label: "轻度 (hqdn3d)" },
          { value: "nlmeans", label: "强力 (nlmeans)" },
        ],
      },
    ],
  },

  // ── 工具与路由 ──────────────────────────────────────────────
  "filter.remux": {
    type: "filter.remux",
    title: "换封装(copy)",
    category: "process",
    subcategory: "util",
    description: "不重新编码，只换容器格式。速度极快，但链路上不能再有其他画面处理。",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "container",
        label: "目标容器",
        type: "select",
        default: "mp4",
        options: [
          { value: "mp4", label: "MP4 (.mp4)" },
          { value: "mkv", label: "Matroska (.mkv)" },
          { value: "mov", label: "QuickTime (.mov)" },
          { value: "ts", label: "MPEG-TS (.ts)" },
          { value: "flv", label: "Flash (.flv)" },
          { value: "webm", label: "WebM (.webm)" },
          { value: "avi", label: "AVI (.avi)" },
        ],
        hint: "会覆盖输出节点的扩展名",
      },
      {
        key: "faststart",
        label: "MP4 快启动(moov 前置)",
        type: "bool",
        default: true,
        hint: "便于边下边播，仅 MP4/MOV 生效",
      },
    ],
  },

  "filter.split": {
    type: "filter.split",
    title: "音视频分离",
    category: "process",
    subcategory: "util",
    description: "把一路媒体拆成「视频」和「音频」两路，分别继续处理或单独输出",
    inputs: [IN()],
    outputs: [
      { id: "v", type: "media", label: "视频" },
      { id: "a", type: "media", label: "音频" },
    ],
    params: [],
  },

  "filter.custom": {
    type: "filter.custom",
    title: "自定义滤镜",
    category: "process",
    subcategory: "util",
    description: "直接写一段 ffmpeg 滤镜串（不含输入/输出标签），灵活扩展未内置的特效。",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "chain",
        label: "滤镜串",
        type: "text",
        default: "",
        hint: "例：gblur=sigma=3 或 volume=2dB；不要写 [0:v] 这类标签",
      },
      {
        key: "appliesTo",
        label: "作用于",
        type: "select",
        default: "video",
        options: [
          { value: "video", label: "仅画面" },
          { value: "audio", label: "仅声音" },
          { value: "both", label: "画面+声音" },
        ],
      },
    ],
  },

  // ── 编码 / 格式 / 落盘（拆分式输出三件套） ─────────────────────
  // 「编码设置」「输出格式」是**透传**处理节点：它们不产生任何滤镜，只在这条媒体上
  // 记录「打算怎么编码 / 装进什么容器」的意图，最终由终点「输出路径」节点统一落到 ffmpeg 参数上。
  "filter.encode": {
    type: "filter.encode",
    title: "编码设置",
    category: "process",
    subcategory: "util",
    paletteGroup: "output",
    description: "只声明「用什么编码器、什么画质」，不改画面。接到下游「输出路径」时生效。",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "vcodec",
        label: "视频编码",
        type: "select",
        group: "encode",
        default: "libx264",
        options: [
          { value: "libx264", label: "H.264 (软编 libx264)" },
          { value: "libx265", label: "H.265 (软编 libx265)" },
          { value: "copy", label: "不重编码 (copy)" },
          { value: "none", label: "丢弃画面（只出音频）" },
        ],
        hint: "本机实测可用的硬件编码器会自动追加到列表里",
      },
      { key: "crf", label: "画质 CRF (越小越清晰)", type: "number", group: "encode", default: 23, min: 0, max: 51 },
      {
        key: "preset",
        label: "编码速度",
        type: "select",
        group: "encode",
        default: "medium",
        options: ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"].map(
          (v) => ({ value: v, label: v })
        ),
      },
      {
        key: "acodec",
        label: "音频编码",
        type: "select",
        group: "encode",
        default: "aac",
        options: [
          { value: "aac", label: "AAC" },
          { value: "libmp3lame", label: "MP3 (libmp3lame)" },
          { value: "flac", label: "FLAC (无损)" },
          { value: "copy", label: "不重编码 (copy)" },
          { value: "none", label: "丢弃音频" },
        ],
      },
      {
        key: "hwaccel",
        label: "硬件解码加速",
        type: "select",
        group: "encode",
        default: "none",
        options: [{ value: "none", label: "无（软解）" }],
        hint: "只影响读取解码，与上面的「视频编码」是两件事",
      },
    ],
  },

  "output.format": {
    type: "output.format",
    title: "输出格式",
    category: "process",
    subcategory: "util",
    paletteGroup: "output",
    description: "只声明目标容器格式（mp4 / mkv / gif …），不改画面。下游「输出路径」会据此定扩展名。",
    inputs: [IN()],
    outputs: [OUT()],
    params: [
      {
        key: "container",
        label: "容器格式",
        type: "select",
        default: "mp4",
        options: [
          { value: "mp4", label: "MP4 (.mp4)" },
          { value: "mkv", label: "Matroska (.mkv)" },
          { value: "mov", label: "QuickTime (.mov)" },
          { value: "webm", label: "WebM (.webm)" },
          { value: "gif", label: "GIF 动图 (.gif)" },
          { value: "avi", label: "AVI (.avi)" },
          { value: "ts", label: "MPEG-TS (.ts)" },
          { value: "flv", label: "Flash (.flv)" },
        ],
      },
      { key: "faststart", label: "MP4 快启动(moov 前置)", type: "bool", default: true, hint: "仅 MP4/MOV 生效" },
      { key: "gifFps", label: "GIF 帧率", type: "number", default: 12, min: 1, hint: "仅 gif 生效" },
      { key: "gifWidth", label: "GIF 宽度", type: "number", default: 0, min: 0, hint: "仅 gif 生效，0=保持原宽" },
      { key: "pixelFormat", label: "像素格式", type: "text", default: "", hint: "可选，如 yuv420p；留空=由编码器决定" },
    ],
  },

  "output.path": {
    type: "output.path",
    title: "输出路径",
    category: "output",
    description: "流水线终点：决定文件写到哪、叫什么名。编码与容器由上游「编码设置」「输出格式」节点决定。输出口可继续接到下一段「文件输入」，实现串行流水。",
    inputs: [IN("输入(可接多条)", true)],
    outputs: [OUT("串联输出")],
    params: [
      {
        key: "naming",
        label: "命名方式",
        type: "select",
        group: "output",
        default: "source",
        options: [
          { value: "manual", label: "手动输入路径" },
          { value: "source", label: "源目录同名(加后缀)" },
          { value: "rule", label: "按规则模板" },
        ],
      },
      { key: "path", label: "输出路径", type: "path", group: "output", default: "output.mp4" },
      { key: "suffix", label: "后缀(如 -out)", type: "text", group: "output", default: "-out" },
      {
        key: "ext",
        label: "扩展名(不含点)",
        type: "text",
        group: "output",
        default: "",
        hint: "留空则自动用上游「输出格式」节点的容器扩展名",
      },
      { key: "rule", label: "规则模板", type: "text", group: "output", default: "{source}{suffix}", hint: "用占位符拼文件名；点「规则模板占位符说明」看全部可用符号。{seq} 是自动序号：按「序号位数」补零；多文件迭代/匹配源时每个文件自动 +1，单文件不显示（规则里不含 {seq} 即可）" },
      { key: "seqStart", label: "序号起始值", type: "number", group: "output", default: 1, min: 0, hint: "自动序号从几开始；多文件迭代/匹配源时每个文件 +1" },
      { key: "seqPad", label: "序号位数(补零)", type: "number", group: "output", default: 0, min: 0, hint: "0=不补零；填 3 则 001/002/003" },
      {
        key: "stillDur",
        label: "静止时长(秒)",
        type: "number",
        group: "output",
        default: 5,
        min: 1,
        hint: "仅当输入是图片且输出为视频格式时生效；接了音频则跟音频等长",
      },
      {
        key: "frameSeq",
        label: "逐帧序列(图片)",
        type: "bool",
        group: "output",
        default: false,
        hint: "勾选且扩展名为图片时，导出每一帧为 xxx_0001.png…",
      },
    ],
  },

  "sink.file": {
    type: "sink.file",
    title: "编码与输出",
    category: "output",
    description: "编码并写出到本地文件。输出口可继续接到下一段处理，实现串行流水。",
    inputs: [IN("输入(可接多条)", true)],
    outputs: [OUT("串联输出")],
    params: [
      {
        key: "naming",
        label: "命名方式",
        type: "select",
        group: "output",
        default: "source",
        options: [
          { value: "manual", label: "手动输入路径" },
          { value: "source", label: "源目录同名(加后缀)" },
          { value: "rule", label: "按规则模板" },
        ],
      },
      { key: "path", label: "输出路径", type: "path", group: "output", default: "output.mp4" },
      { key: "suffix", label: "后缀(如 -out)", type: "text", group: "output", default: "-out" },
      { key: "ext", label: "扩展名(不含点)", type: "text", group: "output", default: "mp4" },
      { key: "rule", label: "规则模板", type: "text", group: "output", default: "{source}{suffix}", hint: "用占位符拼文件名；点「规则模板占位符说明」看全部可用符号。{seq} 是自动序号：按「序号位数」补零；多文件迭代/匹配源时每个文件自动 +1，单文件不显示（规则里不含 {seq} 即可）" },
      { key: "seqStart", label: "序号起始值", type: "number", group: "output", default: 1, min: 0, hint: "自动序号从几开始；多文件迭代/匹配源时每个文件 +1" },
      { key: "seqPad", label: "序号位数(补零)", type: "number", group: "output", default: 0, min: 0, hint: "0=不补零；填 3 则 001/002/003" },
      {
        key: "stillDur",
        label: "静止时长(秒)",
        type: "number",
        group: "output",
        default: 5,
        min: 1,
        hint: "仅当输入是图片且输出为视频格式时生效；接了音频则跟音频等长",
      },
      {
        key: "frameSeq",
        label: "逐帧序列(图片)",
        type: "bool",
        group: "output",
        default: false,
        hint: "勾选且扩展名为图片时，导出每一帧为 xxx_0001.png…",
      },
      { key: "gifFps", label: "GIF 帧率", type: "number", group: "output", default: 12, min: 1, hint: "仅导出 .gif 时生效" },
      {
        key: "gifWidth",
        label: "GIF 宽度",
        type: "number",
        group: "output",
        default: 0,
        min: 0,
        hint: "仅导出 .gif 时生效，0=保持原宽",
      },
      {
        key: "vcodec",
        label: "视频编码",
        type: "select",
        group: "encode",
        default: "libx264",
        options: [
          { value: "libx264", label: "H.264 (软编 libx264)" },
          { value: "libx265", label: "H.265 (软编 libx265)" },
          { value: "copy", label: "不重编码 (copy)" },
          { value: "none", label: "丢弃画面（只出音频）" },
        ],
        hint: "本机实测可用的硬件编码器会自动追加到列表里",
      },
      { key: "crf", label: "画质 CRF (越小越清晰)", type: "number", group: "encode", default: 23, min: 0, max: 51 },
      {
        key: "preset",
        label: "编码速度",
        type: "select",
        group: "encode",
        default: "medium",
        options: ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"].map(
          (v) => ({ value: v, label: v })
        ),
      },
      {
        key: "acodec",
        label: "音频编码",
        type: "select",
        group: "encode",
        default: "aac",
        options: [
          { value: "aac", label: "AAC" },
          { value: "libmp3lame", label: "MP3 (libmp3lame)" },
          { value: "flac", label: "FLAC (无损)" },
          { value: "copy", label: "不重编码 (copy)" },
          { value: "none", label: "丢弃音频" },
        ],
      },
      {
        key: "hwaccel",
        label: "硬件解码加速",
        type: "select",
        group: "encode",
        default: "none",
        options: [{ value: "none", label: "无（软解）" }],
        hint: "只影响读取解码，与上面的「视频编码」是两件事",
      },
    ],
  },
};

/** 处理节点细分品类顺序（用于左侧面板分组展示） */
export const SUB_GROUPS: { key: string; label: string }[] = [
  { key: "transform", label: "画面变换" },
  { key: "clip", label: "片段与节奏" },
  { key: "compose", label: "合成与叠加" },
  { key: "audio", label: "音频处理" },
  { key: "quality", label: "画质调色" },
  { key: "util", label: "工具与路由" },
  { key: "custom", label: "自定义节点" },
];

export function getNodeDef(type: string): NodeDef {
  const def = NODE_DEFS[type];
  if (!def) throw new Error(`未知节点类型: ${type}`);
  return def;
}

export function categoryOf(type: string) {
  return getNodeDef(type).category;
}

/**
 * 旧图（端口分 video/audio/image/file 的版本）迁移到统一 media 端口。
 * 老的 .yjgraph 里 fromPort 可能是 video/audio/image/out，toPort 可能是 video/audio/image/main/overlay/in。
 */
const LEGACY_TYPE_RENAME: Record<string, string> = { "filter.delogo": "filter.mask" };

export function migrateNodeType(type: string): string {
  return LEGACY_TYPE_RENAME[type] ?? type;
}

export function migratePort(nodeType: string, portId: string, dir: "in" | "out"): string {
  const def = NODE_DEFS[migrateNodeType(nodeType)];
  if (!def) return portId;
  const ports = dir === "in" ? def.inputs : def.outputs;
  if (ports.some((p) => p.id === portId)) return portId;
  // overlay 的 main/overlay 保持原名；其余旧端口一律折叠到唯一的 in/out
  return ports[0]?.id ?? portId;
}
