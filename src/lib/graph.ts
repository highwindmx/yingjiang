// 图数据模型 —— 与 UI / 框架无关，纯数据。
// 这是「节点组合」模型的核心：输入 / 处理 / 输出都是节点，靠端口连接。
//
// 【端口模型（v2 简化）】
// 端口只有一种类型 "media"，代表「一路媒体」——里面可能有画面、可能有声音、可能都有。
// 不再区分 video / audio / image / file 端口：
//   - 想单独换音轨？多加一个「音频输入」节点接进去就行；
//   - 想串联？「编码与输出」的输出口本身就是 media，直接接下一个处理节点。
// 少一种类型，就少一整类「连不上/接错口」的困惑。

export type PortType = "media";

export interface Port {
  id: string;
  /** 目前恒为 "media"，保留字段是为了 handle 编码与未来扩展 */
  type: PortType;
  label?: string;
  /** 该输入口是否允许接多条线（拼接/混音/输出节点需要） */
  multi?: boolean;
}

export type ParamType = "text" | "number" | "select" | "bool" | "path" | "color" | "time" | "filelist";

export interface ParamDef {
  key: string;
  label: string;
  type: ParamType;
  default?: unknown;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  /** 属性面板分区：output=输出 / encode=编码，省略则归入「参数」 */
  group?: "output" | "encode";
  /** 属性面板上的补充说明（灰色小字） */
  hint?: string;
  /** 是否必填：属性面板里未填会标红提示 */
  required?: boolean;
}

export type NodeCategory = "source" | "process" | "output";

/**
 * 「自定义节点」的编译模板。只有用户在界面上定义出来的节点类型才有这个字段，
 * 内置节点的生成逻辑写死在 compile.ts 里，不需要它。
 */
export interface CustomCompile {
  template: "filter" | "source" | "output";
  /** 滤镜模板：一段 ffmpeg 滤镜串，里面的 {key} 会被同名参数的值替换 */
  filter?: string;
  appliesTo?: "video" | "audio" | "both";
}

/** 节点类型定义（元数据 + 端口 + 参数 scheme），UI 与编译器共用 */
export interface NodeDef {
  type: string;
  title: string;
  category: NodeCategory;
  /** 处理节点细分品类，仅用于左侧面板分组（如 画面变换 / 合成叠加） */
  subcategory?: string;
  /** 左侧面板的归类（覆盖 category，仅影响 Palette 分组；编译仍看 category） */
  paletteGroup?: NodeCategory;
  description?: string;
  inputs: Port[];
  outputs: Port[];
  params: ParamDef[];
  /** 仅自定义节点有：编译时按这份模板生成滤镜 / 源 / 输出 */
  compile?: CustomCompile;
}

/** 图里的一个具体节点实例 */
export interface GraphNode {
  id: string;
  type: string;
  params: Record<string, unknown>;
  x?: number;
  y?: number;
}

/** 一条有向边：从某节点的输出端口连到另一节点的输入端口 */
export interface Edge {
  id: string;
  from: string; // 源节点 id
  fromPort: string; // 源节点输出端口 id
  to: string; // 目标节点 id
  toPort: string; // 目标节点输入端口 id
}

export interface Graph {
  nodes: GraphNode[];
  edges: Edge[];
}

export function newId(prefix = "n"): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * 返回图中所有无向连通分量，每个分量是一个独立 Graph 子图。
 * 用于「按连通分量自动拆队」：两条互不相连的线会被拆成两个任务。
 */
export function connectedComponents(g: Graph): Graph[] {
  const adj = new Map<string, string[]>();
  for (const n of g.nodes) adj.set(n.id, []);
  for (const e of g.edges) {
    if (!adj.has(e.from) || !adj.has(e.to)) continue;
    adj.get(e.from)!.push(e.to);
    adj.get(e.to)!.push(e.from);
  }
  const seen = new Set<string>();
  const comps: Graph[] = [];
  for (const n of g.nodes) {
    if (seen.has(n.id)) continue;
    const stack = [n.id];
    const ids: string[] = [];
    seen.add(n.id);
    while (stack.length) {
      const cur = stack.pop()!;
      ids.push(cur);
      for (const nb of adj.get(cur) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          stack.push(nb);
        }
      }
    }
    const idset = new Set(ids);
    comps.push({
      nodes: g.nodes.filter((x) => idset.has(x.id)),
      edges: g.edges.filter((e) => idset.has(e.from) && idset.has(e.to)),
    });
  }
  return comps;
}

// ── 迭代源（批量多文件）展开 ────────────────────────────────────────────
// 「迭代源」节点持有一个文件列表，加入队列时把整张图复制 N 份，
// 每份把迭代源换成一个具体的源节点（沿用同一个 id，连线因此保持不变），
// 并把下游参数里的占位符 {seq} / {name} / {ext} 解析成这一份的实际值。
// 编译器永远看不到迭代源：compileGraph 遇到它会直接报错。

export const ITERATOR_TYPE = "iterator.source";
export const ITER_MATCH_TYPE = "iterator.match";

const ITER_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "bmp", "gif"]);
const ITER_AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg"]);

/** 文件名（去掉目录与扩展名） */
export function baseNameOf(p: string): string {
  const file = p.split(/[\\/]/).pop() ?? p;
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(0, dot) : file;
}

/** 扩展名（小写、不含点）；没有扩展名则返回空串 */
export function extNameOf(p: string): string {
  const file = p.split(/[\\/]/).pop() ?? p;
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(dot + 1).toLowerCase() : "";
}

/** 按扩展名给迭代出的文件挑一个具体源节点类型 */
export function concreteSourceType(path: string): string {
  const e = extNameOf(path);
  if (ITER_IMAGE_EXTS.has(e)) return "source.image";
  if (ITER_AUDIO_EXTS.has(e)) return "source.audio";
  return "source.file";
}

/** 把字符串里的 {seq}（自动序号，按位数补零）/ {name}/{ext} 替换掉 */
export function resolvePlaceholders(s: string, ctx: { name: string; ext: string; seq?: string }): string {
  return s
    .split("{name}").join(ctx.name)
    .split("{ext}").join(ctx.ext)
    .split("{seq}").join(ctx.seq ?? "");
}

/** 匹配源分组展开用的占位符：在 resolvePlaceholders 基础上再加 {video}/{audio}/{sub} 三个角色路径 */
export function resolveMatchPlaceholders(
  s: string,
  ctx: { name: string; ext: string; seq?: string; video: string; audio: string; sub: string }
): string {
  return resolvePlaceholders(s, ctx)
    .split("{video}").join(ctx.video)
    .split("{audio}").join(ctx.audio)
    .split("{sub}").join(ctx.sub);
}

/** 把逗号/空格/分号分隔的扩展名字符串解析成小写集合 */
function parseExtSet(v: unknown): Set<string> {
  return new Set(
    String(v ?? "")
      .split(/[,;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/** 给匹配源分组里的某个角色文件造一个具体源节点（视频/图片/音频，由扩展名决定） */
function makeMatchSource(path: string, id: string, pos: { x: number; y: number }): GraphNode {
  return { id, type: concreteSourceType(path), params: { path }, x: pos.x, y: pos.y };
}

/**
 * 匹配源（iterator.match）展开：把选中的文件按「文件名（去后缀）」分组，
 * 每个组 = 一个任务。媒体角色（video/audio）展开成具体源节点并接管原来的连线；
 * 字幕角色只在上下文里提供 {sub} 占位符，供字幕节点的文件路径参数引用。
 */
function expandMatch(graph: Graph, match: GraphNode): Graph[] {
  const files = (Array.isArray(match.params.files) ? (match.params.files as unknown[]) : [])
    .map(String)
    .map((f) => f.trim())
    .filter(Boolean);
  // 回退到节点定义里的默认值：params 里没显式带 videoExt 时（如预设只存了 files），
  // 不能让 parseExtSet 得到空集、导致图片/音频全匹配不上、输出接不上。
  const FALLBACK_VIDEO_EXT = "png,jpg,jpeg,webp,bmp,mp4,mov,mkv,avi,webm,flv,wmv";
  const FALLBACK_AUDIO_EXT = "mp3,wav,aac,m4a,flac,ogg";
  const FALLBACK_SUB_EXT = "srt,ass,vtt";
  const vExt = parseExtSet(match.params.videoExt ?? FALLBACK_VIDEO_EXT);
  const aExt = parseExtSet(match.params.audioExt ?? FALLBACK_AUDIO_EXT);
  const sExt = parseExtSet(match.params.subExt ?? FALLBACK_SUB_EXT);

  const groups = new Map<string, { video?: string; audio?: string; sub?: string }>();
  for (const f of files) {
    const stem = baseNameOf(f);
    const ext = extNameOf(f);
    const g = groups.get(stem) ?? {};
    if (vExt.has(ext)) g.video = f;
    else if (aExt.has(ext)) g.audio = f;
    else if (sExt.has(ext)) g.sub = f;
    groups.set(stem, g);
  }
  const stems = [...groups.keys()];
  if (stems.length === 0) return [];
  const sink = graph.nodes.find((n) => n.type === "output.path" || n.type === "sink.file");
  const seqStart = Number((sink?.params as any)?.seqStart ?? 1);
  const seqPad = Number((sink?.params as any)?.seqPad ?? 0);

  return stems.map((stem, idx) => {
    const grp = groups.get(stem)!;
    const clone: Graph = JSON.parse(JSON.stringify(graph));
    clone.nodes = clone.nodes.filter((n) => n.id !== match.id);
    const n = seqStart + idx;
    const ctx = { name: stem, ext: "", seq: String(n).padStart(seqPad, "0"), video: grp.video ?? "", audio: grp.audio ?? "", sub: grp.sub ?? "" };
    const basePos = { x: match.x ?? 0, y: match.y ?? 0 };
    // 把本任务的序号写回输出节点：仅当输出用「按规则模板」且模板含 {seq} 时才有意义
    // （多文件批量每个文件 +1）。source / rule 不含 {seq} 时写回会污染参数、甚至误带序号，故跳过。
    const sinkNode = clone.nodes.find((nn) => nn.type === "output.path" || nn.type === "sink.file");
    if (sinkNode) {
      const sn = String(sinkNode.params.naming ?? "source");
      const sr = String(sinkNode.params.rule ?? "");
      if (sn === "rule" && sr.includes("{seq}")) sinkNode.params.seqStart = n;
    }

    // 媒体角色：有连线才建源节点并接管该角色的连线（fromPort 改回 out）
    const wire = (role: "video" | "audio", path?: string) => {
      if (!path) return;
      if (!clone.edges.some((e) => e.from === match.id && e.fromPort === role)) return;
      const sn = makeMatchSource(path, `match_${match.id}_${role}_${idx}`, { x: basePos.x, y: basePos.y });
      clone.nodes.push(sn);
      for (const e of clone.edges) {
        if (e.from === match.id && e.fromPort === role) {
          e.from = sn.id;
          e.fromPort = "out";
        }
      }
    };
    wire("video", grp.video);
    wire("audio", grp.audio);

    // 丢掉仍指向已删除匹配节点的悬空边（未接线的角色）
    clone.edges = clone.edges.filter((e) => e.from !== match.id);

    // 占位符替换到所有字符串参数（{sub} 让字幕节点等引用到对应文件）
    for (const n of clone.nodes) {
      for (const k of Object.keys(n.params)) {
        const val = n.params[k];
        if (typeof val === "string") n.params[k] = resolveMatchPlaceholders(val, ctx);
      }
    }
    return clone;
  });
}

/**
 * 把含「迭代源」的图展开成 N 张具体图（每个文件一张）。
 * - 没有迭代源 → 原样返回 [graph]
 * - 迭代源文件列表为空 → 返回 []（调用方应提示「迭代源没有文件」）
 * 限制：只展开**找到的第一个**迭代源；多个迭代源的笛卡尔积展开留作后续增强。
 */
export function expandIterators(graph: Graph): Graph[] {
  const match = graph.nodes.find((n) => n.type === ITER_MATCH_TYPE);
  if (match) return expandMatch(graph, match);
  const iter = graph.nodes.find((n) => n.type === ITERATOR_TYPE);
  if (!iter) return [graph];
  const raw = iter.params.files;
  const files = (Array.isArray(raw) ? raw : []).map((f) => String(f)).filter((f) => f.trim() !== "");
  if (files.length === 0) return [];

  const sink = graph.nodes.find((n) => n.type === "output.path" || n.type === "sink.file");
  const seqStart = Number((sink?.params as any)?.seqStart ?? 1);
  const seqPad = Number((sink?.params as any)?.seqPad ?? 0);
  return files.map((f, idx) => {
    const n = seqStart + idx;
    const ctx = { name: baseNameOf(f), ext: extNameOf(f), seq: String(n).padStart(seqPad, "0") };
    const clone: Graph = JSON.parse(JSON.stringify(graph));
    const sinkNode = clone.nodes.find((nn) => nn.type === "output.path" || nn.type === "sink.file");
    if (sinkNode) {
      const sn = String(sinkNode.params.naming ?? "source");
      const sr = String(sinkNode.params.rule ?? "");
      if (sn === "rule" && sr.includes("{seq}")) sinkNode.params.seqStart = n;
    }
    for (const n of clone.nodes) {
      if (n.id === iter.id) {
        n.type = concreteSourceType(f);
        delete n.params.files;
        n.params.path = f;
        continue;
      }
      for (const k of Object.keys(n.params)) {
        const v = n.params[k];
        if (typeof v === "string") n.params[k] = resolvePlaceholders(v, ctx);
      }
    }
    return clone;
  });
}
