// 系统内置预设：常用流水线的现成节点图，一键铺到画布上。
// 只写「与默认值不同」的参数，其余由 fromGraph 按节点定义补齐。
import type { Graph, GraphNode } from "./graph.ts";

interface Spec {
  id: string;
  type: string;
  x: number;
  y: number;
  params?: Record<string, unknown>;
}

/**
 * 连线：[fromId, toId] | [fromId, toId, toPort] | [fromId, toId, toPort, fromPort]。
 * 端口默认 out(源) → in(目标)；匹配源等带多输出口的节点需用第 4 元素指定 fromPort。
 */
type Link = [string, string] | [string, string, string] | [string, string, string, string];

function g(nodes: Spec[], links: Link[]): Graph {
  const gnodes: GraphNode[] = nodes.map((n) => ({
    id: n.id,
    type: n.type,
    params: n.params ?? {},
    x: n.x,
    y: n.y,
  }));
  const edges = links.map((lk, i) => {
    const [from, to] = lk;
    const toPort = (lk.length >= 3 ? lk[2] : "in") ?? "in";
    const fromPort = (lk.length >= 4 ? lk[3] : "out") ?? "out";
    return { id: `pe${i}`, from, fromPort, to, toPort };
  });
  return { nodes: gnodes, edges };
}

export interface PresetDef {
  name: string;
  desc: string;
  /** 分组键，对应 PRESET_CATEGORIES；缺省归入「其他」 */
  category?: string;
  graph: Graph;
}

/** 系统预设的分组顺序（用于预设抽屉里按类展示） */
export const PRESET_CATEGORIES: { key: string; label: string }[] = [
  { key: "transcode", label: "转码与格式" },
  { key: "video", label: "画面处理" },
  { key: "audio", label: "音频处理" },
  { key: "compose", label: "合成与字幕" },
  { key: "batch", label: "批量与迭代" },
];

const Y = 160;

export const BUILTIN_PRESETS: PresetDef[] = [
  {
    name: "转码 H.264（同目录输出）",
    desc: "最常用：重新编码成 mp4，输出到源文件旁边，文件名加 -out",
    category: "transcode",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "o", type: "sink.file", x: 380, y: Y, params: { naming: "source", suffix: "-out", ext: "mp4" } },
      ],
      [["s", "o"]]
    ),
  },
  {
    name: "转码 H.264（拆分节点示例）",
    desc: "编码 / 格式 / 路径拆成三个节点，方便单独复用与调整",
    category: "transcode",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "e", type: "filter.encode", x: 300, y: Y, params: { vcodec: "libx264", crf: 23, preset: "medium" } },
        { id: "f", type: "output.format", x: 560, y: Y, params: { container: "mp4", faststart: true } },
        { id: "o", type: "output.path", x: 820, y: Y, params: { naming: "source", suffix: "-out2", ext: "mp4" } },
      ],
      [
        ["s", "e"],
        ["e", "f"],
        ["f", "o"],
      ]
    ),
  },
  {
    name: "批量转码（迭代器示例）",
    desc: "迭代源里选一批文件，加入队列时自动摊成 N 个任务；输出名用 {name} 占位符",
    category: "batch",
    graph: g(
      [
        { id: "s", type: "iterator.source", x: 40, y: Y, params: { files: [] } },
        { id: "e", type: "filter.encode", x: 320, y: Y, params: { vcodec: "libx264", crf: 23, preset: "medium" } },
        { id: "f", type: "output.format", x: 600, y: Y, params: { container: "mp4", faststart: true } },
        { id: "o", type: "output.path", x: 880, y: Y, params: { naming: "manual", path: "{name}-out.mp4" } },
      ],
      [
        ["s", "e"],
        ["e", "f"],
        ["f", "o"],
      ]
    ),
  },
  {
    name: "压到 1080p",
    desc: "缩放到 1920×1080 后重新编码",
    category: "video",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "f", type: "filter.scale", x: 320, y: Y, params: { width: 1920, height: -2 } },
        { id: "o", type: "sink.file", x: 620, y: Y, params: { naming: "source", suffix: "-1080p", ext: "mp4" } },
      ],
      [
        ["s", "f"],
        ["f", "o"],
      ]
    ),
  },
  {
    name: "提取音频 MP3",
    desc: "丢掉画面只留声音，导出 mp3",
    category: "transcode",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        {
          id: "o",
          type: "sink.file",
          x: 380,
          y: Y,
          params: { naming: "source", suffix: "", ext: "mp3", vcodec: "none", acodec: "libmp3lame" },
        },
      ],
      [["s", "o"]]
    ),
  },
  {
    name: "换封装为 MP4（不重编码）",
    desc: "秒级完成，只换容器不动画质",
    category: "transcode",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "r", type: "filter.remux", x: 320, y: Y, params: { container: "mp4", faststart: true } },
        { id: "o", type: "sink.file", x: 620, y: Y, params: { naming: "source", suffix: "-remux", ext: "mp4" } },
      ],
      [
        ["s", "r"],
        ["r", "o"],
      ]
    ),
  },
  {
    name: "剪一段（时长剪切）",
    desc: "截取 0–10 秒，改好起止时间再跑",
    category: "video",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "t", type: "filter.trim", x: 320, y: Y, params: { start: 0, end: 10 } },
        { id: "o", type: "sink.file", x: 620, y: Y, params: { naming: "source", suffix: "-clip", ext: "mp4" } },
      ],
      [
        ["s", "t"],
        ["t", "o"],
      ]
    ),
  },
  {
    name: "竖屏 9:16（裁剪 + 缩放）",
    desc: "从横屏中间裁出竖屏再缩到 1080×1920",
    category: "video",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "c", type: "filter.crop", x: 300, y: Y, params: { w: 608, h: 1080, x: 656, y: 0 } },
        { id: "f", type: "filter.scale", x: 560, y: Y, params: { width: 1080, height: 1920 } },
        { id: "o", type: "sink.file", x: 820, y: Y, params: { naming: "source", suffix: "-vertical", ext: "mp4" } },
      ],
      [
        ["s", "c"],
        ["c", "f"],
        ["f", "o"],
      ]
    ),
  },
  {
    name: "加文字水印",
    desc: "右下角叠字，改文案与字号即可",
    category: "compose",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "w", type: "filter.text_watermark", x: 320, y: Y, params: { text: "影匠", pos: "br" } },
        { id: "o", type: "sink.file", x: 640, y: Y, params: { naming: "source", suffix: "-wm", ext: "mp4" } },
      ],
      [
        ["s", "w"],
        ["w", "o"],
      ]
    ),
  },
  {
    name: "遮住台标（遮罩水印）",
    desc: "用邻域修复盖掉左上角一块区域",
    category: "video",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "m", type: "filter.mask", x: 320, y: Y, params: { mode: "delogo", x: 20, y: 20, w: 160, h: 60 } },
        { id: "o", type: "sink.file", x: 640, y: Y, params: { naming: "source", suffix: "-clean", ext: "mp4" } },
      ],
      [
        ["s", "m"],
        ["m", "o"],
      ]
    ),
  },
  {
    name: "两段视频拼接",
    desc: "把两个文件首尾相接（按连线顺序）",
    category: "compose",
    graph: g(
      [
        { id: "a", type: "source.file", x: 40, y: 90 },
        { id: "b", type: "source.file", x: 40, y: 250 },
        { id: "c", type: "filter.concat", x: 340, y: Y },
        { id: "o", type: "sink.file", x: 640, y: Y, params: { naming: "source", suffix: "-concat", ext: "mp4" } },
      ],
      [
        ["a", "c"],
        ["b", "c"],
        ["c", "o"],
      ]
    ),
  },
  {
    name: "视频配背景音乐",
    desc: "原声与音乐混音后输出",
    category: "compose",
    graph: g(
      [
        { id: "v", type: "source.file", x: 40, y: 90 },
        { id: "m", type: "source.audio", x: 40, y: 250 },
        { id: "x", type: "filter.amix", x: 340, y: Y, params: { duration: "first" } },
        { id: "o", type: "sink.file", x: 640, y: Y, params: { naming: "source", suffix: "-bgm", ext: "mp4" } },
      ],
      [
        ["v", "x"],
        ["m", "x"],
        ["x", "o"],
      ]
    ),
  },
  {
    name: "旋转 90°",
    desc: "手机竖拍横躺的救命预设",
    category: "video",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "r", type: "filter.rotate", x: 320, y: Y, params: { angle: "90" } },
        { id: "o", type: "sink.file", x: 620, y: Y, params: { naming: "source", suffix: "-rot", ext: "mp4" } },
      ],
      [
        ["s", "r"],
        ["r", "o"],
      ]
    ),
  },
  {
    name: "图片 + 音频 → 视频",
    desc: "一张静图配一段音频，做成等长视频",
    category: "compose",
    graph: g(
      [
        { id: "i", type: "source.image", x: 40, y: 90 },
        { id: "a", type: "source.audio", x: 40, y: 250 },
        { id: "o", type: "sink.file", x: 400, y: Y, params: { naming: "source", suffix: "-still", ext: "mp4" } },
      ],
      [
        ["i", "o"],
        ["a", "o"],
      ]
    ),
  },
  {
    name: "加硬字幕",
    desc: "把 .srt/.ass 字幕烧进画面，再重新编码导出",
    category: "compose",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "w", type: "filter.subtitle", x: 320, y: Y, params: { mode: "burn", fontsize: 28, margin: 20 } },
        { id: "o", type: "sink.file", x: 620, y: Y, params: { naming: "source", suffix: "-sub", ext: "mp4" } },
      ],
      [
        ["s", "w"],
        ["w", "o"],
      ]
    ),
  },
  {
    name: "加软字幕（保留字幕轨）",
    desc: "字幕作为可开关的字幕轨封装进文件，不烙进画面",
    category: "compose",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "w", type: "filter.subtitle", x: 320, y: Y, params: { mode: "soft" } },
        { id: "o", type: "sink.file", x: 620, y: Y, params: { naming: "source", suffix: "-softsub", ext: "mp4" } },
      ],
      [
        ["s", "w"],
        ["w", "o"],
      ]
    ),
  },
  {
    name: "抽帧 / 截图",
    desc: "截取某一时刻的单张画面（改成图片扩展名即导出 PNG/JPG）",
    category: "transcode",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "o", type: "sink.file", x: 400, y: Y, params: { naming: "source", suffix: "-frame", ext: "png" } },
      ],
      [["s", "o"]]
    ),
  },
  {
    name: "导出 GIF 动图",
    desc: "把一段视频转成 GIF（可在输出节点调帧率与宽度）",
    category: "transcode",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "o", type: "sink.file", x: 400, y: Y, params: { naming: "source", suffix: "", ext: "gif", gifFps: 12, gifWidth: 480 } },
      ],
      [["s", "o"]]
    ),
  },
  {
    name: "音量归一化",
    desc: "统一响度（loudnorm），适合不同麦克风录的素材",
    category: "audio",
    graph: g(
      [
        { id: "s", type: "source.file", x: 40, y: Y },
        { id: "v", type: "filter.volume", x: 320, y: Y, params: { mode: "loudnorm" } },
        { id: "o", type: "sink.file", x: 620, y: Y, params: { naming: "source", suffix: "-norm", ext: "mp4" } },
      ],
      [
        ["s", "v"],
        ["v", "o"],
      ]
    ),
  },
  // ── 匹配源演示：一个任务 = 一组同名文件 ──────────────────────────────
  {
    name: "视频+字幕 批量（匹配源）",
    desc: "选 movie.mp4 + movie.srt 这类同名文件，每组自动生成一个带硬字幕的任务。字幕路径用 {sub} 占位。",
    category: "batch",
    graph: g(
      [
        { id: "m", type: "iterator.match", x: 40, y: Y, params: { files: [] } },
        { id: "w", type: "filter.subtitle", x: 340, y: Y, params: { mode: "burn", file: "{sub}", fontsize: 28, margin: 20 } },
        { id: "o", type: "output.path", x: 680, y: Y, params: { naming: "manual", path: "{name}-sub.mp4" } },
      ],
      [
        ["m", "w", "in", "video"],
        ["w", "o"],
      ]
    ),
  },
  {
    name: "图片+音频 批量（匹配源）",
    desc: "① 点「匹配源(同名组合)」节点 → 右侧「选择多个文件」；② 选中 cover.png + cover.mp3 这类同名文件（文件名相同、扩展名不同）；③ 每组自动合成等长图片视频。命名用 {name} 占位符。",
    category: "batch",
    graph: g(
      [
        { id: "m", type: "iterator.match", x: 40, y: Y, params: { files: [], videoExt: "png,jpg,jpeg,webp,bmp,mp4,mov,mkv,avi,webm,flv,wmv", audioExt: "mp3,wav,aac,m4a,flac,ogg" } },
        { id: "o", type: "output.path", x: 400, y: Y, params: { naming: "manual", path: "{name}.mp4", stillDur: 5 } },
      ],
      [
        ["m", "o", "in", "video"],
        ["m", "o", "in", "audio"],
      ]
    ),
  },
];
