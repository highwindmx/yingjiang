// 图 → FFmpeg 命令的编译器。
//
// 【核心模型】每条连线上跑的是一路「媒体」MRef：
//     { v?: 画面流引用, a?: 声音流引用, still?: 是否静止帧, copy?: 是否要求不重编码 }
// 处理节点默认只改画面、把声音原样透传，所以「音频跟着视频走」是天然行为，
// 不需要任何回溯猜测。要换声音就多接一路「音频输入」到输出节点。
import { ITERATOR_TYPE, connectedComponents, expandIterators, type Graph, type GraphNode } from "./graph.ts";
import { getNodeDef, categoryOf } from "./nodes.ts";

export interface OutputSpec {
  maps: string[];
  args: string[];
  path: string;
}

export interface FFmpegJob {
  inputs: string[];
  preArgs?: string[]; // 如硬件加速 -hwaccel，置于 -i 之前
  filterComplex?: string;
  outputs: OutputSpec[];
}

/** 一路媒体的流引用。v/a 为 filtergraph 标签 [pN] 或输入流 [i:v] */
export interface MRef {
  v?: string;
  a?: string;
  /** 画面来自静态图片（需要 loop 才能变成视频） */
  still?: boolean;
  /** 源文件探测到的时长（秒），静止视频用它精确截断，规避 lossy 音频填充导致 -shortest 尾巴静音 */
  duration?: number;
  /** 链路上没有任何画面滤镜，可以走 -c copy */
  copy?: boolean;
  /** 换封装节点指定的目标容器，会覆盖输出扩展名 */
  container?: string;
  /** MP4 快启动 */
  faststart?: boolean;
  /** 软字幕轨：额外 -i 进来的字幕文件，ei 为 extraInputs 下标（最终输入索引 = 源输入数 + ei） */
  sub?: { ei: number; path: string };
  /** 「编码设置」节点声明的编码意图，由终点「输出路径」节点消费 */
  enc?: { vcodec?: string; crf?: number; preset?: string; acodec?: string; hwaccel?: string };
  /** 「输出格式」节点声明的容器意图，由终点「输出路径」节点消费 */
  fmt?: { container?: string; faststart?: boolean; gifFps?: number; gifWidth?: number; pixelFormat?: string };
}

const portKey = (nodeId: string, portId: string) => `${nodeId}:${portId}`;

/** 拓扑排序：Kahn 算法，保证上游先于下游被处理 */
function topo(graph: Graph, byId: Map<string, GraphNode>): GraphNode[] {
  const indeg = new Map(graph.nodes.map((n) => [n.id, 0]));
  const adj = new Map(graph.nodes.map((n) => [n.id, [] as string[]]));
  for (const e of graph.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
    adj.get(e.from)!.push(e.to);
  }
  const q = graph.nodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
  const order: GraphNode[] = [];
  const seen = new Set<string>();
  while (q.length) {
    const id = q.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(byId.get(id)!);
    for (const nx of adj.get(id)!) {
      indeg.set(nx, (indeg.get(nx) ?? 0) - 1);
      if ((indeg.get(nx) ?? 0) === 0) q.push(nx);
    }
  }
  for (const n of graph.nodes) if (!seen.has(n.id)) order.push(n); // 容错：有环也别丢节点
  return order;
}

/** 收集某个输入端口上连进来的所有 MRef，按连线顺序 */
function inletsOf(graph: Graph, refs: Map<string, MRef>, nodeId: string, portId: string): MRef[] {
  return graph.edges
    .filter((e) => e.to === nodeId && e.toPort === portId)
    .map((e) => refs.get(portKey(e.from, e.fromPort)))
    .filter((r): r is MRef => !!r);
}

export function compileGraph(graph: Graph): FFmpegJob {
  // 迭代源是「加入队列时展开」的虚拟节点，编译器只认展开后的具体源
  if (graph.nodes.some((n) => n.type === ITERATOR_TYPE))
    throw new Error("迭代源必须在加入队列时展开，不应直接编译");
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const sources = graph.nodes.filter((n) => categoryOf(n.type) === "source");
  const sinks = graph.nodes.filter((n) => categoryOf(n.type) === "output");
  if (sources.length === 0) throw new Error("图缺少源节点（文件 / 图片 / 音频输入）");
  if (sinks.length === 0) throw new Error("图缺少输出节点（编码与输出）");

  const inputs: string[] = [];
  const refs = new Map<string, MRef>();
  const filterParts: string[] = [];
  let pcount = 0;
  const newLabel = () => `[p${pcount++}]`;
  const preArgs: string[] = [];
  let hwaccelAdded = false;
  // 处理节点（如软字幕）可能要追加额外 -i 输入（字幕文件）。先收着，拓扑结束后统一接在源输入后面，
  // 再据此把 ei（extraInputs 下标）换算成真实输入索引，避免中途追加打乱已有索引。
  const extraInputs: string[] = [];
  const addInput = (path: string): number => {
    extraInputs.push(path);
    return extraInputs.length - 1;
  };

  const sinkSpecs: SinkSpec[] = [];

  for (const node of topo(graph, byId)) {
    const def = getNodeDef(node.type);
    const cat = categoryOf(node.type);

    if (cat === "source") {
      // 串联源：上游 sink 已把流写进本节点的输出口，无需再开 -i
      const upstream = inletsOf(graph, refs, node.id, "in");
      if (upstream.length > 0) {
        refs.set(portKey(node.id, "out"), upstream[0]);
        continue;
      }
      const i = inputs.length;
      const path = String(node.params.path ?? "").trim();
      if (!path) throw new Error(`源节点「${def.title}」还没选文件`);
      inputs.push(path);
      // 探测到的时长（秒）：静止视频用它精确截断音频，规避 lossy 音频编码填充造成的尾巴静音
      const dur = Number((node.params as any).duration);
      const duration = Number.isFinite(dur) && dur > 0 ? dur : undefined;
      if (node.type === "source.image") refs.set(portKey(node.id, "out"), { v: `[${i}:v]`, still: true, copy: true, duration });
      else if (node.type === "source.audio") refs.set(portKey(node.id, "out"), { a: `[${i}:a]`, copy: true, duration });
      else {
        // 仅当探测确认有音轨时才声明音频。video-only 文件若乐观声明 [i:a]，
        // 下游「倒放/剪切/变速/淡入淡出」会引用不存在的音轨，导致整条命令绑定失败。
        const ref: MRef = { v: `[${i}:v]`, copy: true, duration };
        if (node.params.hasAudio === true) ref.a = `[${i}:a]`;
        refs.set(portKey(node.id, "out"), ref);
      }
      continue;
    }

    if (cat === "process") {
      const ins: Record<string, MRef[]> = {};
      for (const port of def.inputs) ins[port.id] = inletsOf(graph, refs, node.id, port.id);
      if (Object.values(ins).every((r) => r.length === 0))
        throw new Error(`处理节点「${def.title}」没有接任何输入`);
      // 音视频分离：一个输入拆成「视频」「音频」两路输出，分别登记到对应端口
      if (node.type === "filter.split") {
        const vin = ins.in?.[0] ?? ins.v?.[0];
        if (!vin) throw new Error("分离节点没有输入");
        if (!vin.v && !vin.a) throw new Error("分离节点输入里既无画面也无声音");
        if (vin.v) refs.set(portKey(node.id, "v"), { ...vin, copy: false });
        if (vin.a) refs.set(portKey(node.id, "a"), { ...vin, copy: false });
        continue;
      }
      const out = buildFilter(node, ins, filterParts, newLabel, addInput);
      refs.set(portKey(node.id, "out"), out);
      continue;
    }

    // 输出节点
    const feed = inletsOf(graph, refs, node.id, "in");
    const sp = buildOutput(node, feed, graph, byId, sources, filterParts, newLabel);
    // 硬件解码：legacy sink 写在自己参数上，拆分式则来自上游「编码设置」节点
    const hw = String(node.params.hwaccel ?? feed.find((m) => m.enc?.hwaccel)?.enc?.hwaccel ?? "none");
    if (!hwaccelAdded && hw && hw !== "none") {
      preArgs.push("-hwaccel", hw);
      hwaccelAdded = true;
    }
    // 串联：把本节点解析出的流透传给输出口，供下游继续处理
    refs.set(portKey(node.id, "out"), { v: sp.videoRef, a: sp.audioRef, still: sp.still });
    sinkSpecs.push(sp);
  }

  // 多个输出共用同一条 filter 流 → 必须 split 扇出，否则 ffmpeg 报 "already used"
  const usedV = new Map<string, number>();
  for (const s of sinkSpecs) if (s.videoRef?.startsWith("[p")) usedV.set(s.videoRef, (usedV.get(s.videoRef) ?? 0) + 1);
  const splitMap = new Map<string, string[]>();
  for (const [label, count] of usedV) {
    if (count > 1) {
      const outs = Array.from({ length: count }, (_, k) => `[${label.slice(1, -1)}s${k}]`);
      splitMap.set(label, outs);
      filterParts.push(`${label}split=${count}${outs.join("")}`);
    }
  }

  // 把处理节点追加的额外输入（软字幕文件等）接到源输入后面，并据此解析最终索引
  const baseInputCount = inputs.length;
  inputs.push(...extraInputs);

  const outputs: OutputSpec[] = sinkSpecs.map((sp, i) => {
    let vref = sp.videoRef;
    if (vref && splitMap.has(vref)) {
      const outs = splitMap.get(vref)!;
      const occ = sinkSpecs.slice(0, i).filter((s) => s.videoRef === vref).length;
      vref = outs[occ];
    }
    const maps: string[] = [];
    if (vref) maps.push(toMapRef(vref, false));
    if (sp.audioRef) maps.push(toMapRef(sp.audioRef, true));
    if (sp.subEI !== undefined) maps.push(`${baseInputCount + sp.subEI}:s`);
    return { maps, args: sp.args, path: sp.path };
  });

  return {
    inputs,
    preArgs: preArgs.length ? preArgs : undefined,
    filterComplex: filterParts.length ? filterParts.join(";") : undefined,
    outputs,
  };
}

/**
 * 把内部流引用转成合法的 -map 参数。
 * 方括号 [xxx] 是 filtergraph 的 linklabel 语法，只对 filter 产出的 [pN] 有效；
 * 直接引用输入文件的流必须写成 `0:v` / `0:a`，写成 `[0:v]` 会被 ffmpeg 当成找不到的标签而报错。
 * 音频额外加 `?` 变为可选，这样源文件没有音轨时不会整条命令失败。
 */
function toMapRef(ref: string, optionalAudio: boolean): string {
  const m = /^\[(\d+):([av])\]$/.exec(ref);
  if (!m) return ref;
  return `${m[1]}:${m[2]}${optionalAudio ? "?" : ""}`;
}

// ── 处理节点：输入若干路媒体 → 输出一路媒体 ──────────────────────────────

function buildFilter(
  node: GraphNode,
  ins: Record<string, MRef[]>,
  parts: string[],
  newLabel: () => string,
  addInput: (path: string) => number
): MRef {
  const p = node.params;
  const def = getNodeDef(node.type);
  const first = ins.in?.[0] ?? ins.main?.[0];
  /** 只改画面的滤镜通用外壳：声音、still、container、sub 等元信息原样带走 */
  const videoOnly = (chain: string): MRef => {
    if (!first?.v) throw new Error(`节点「${def.title}」的输入里没有画面`);
    const out = newLabel();
    parts.push(`${first.v}${chain}${out}`);
    return { ...first, v: out, copy: false };
  };

  // 自定义节点（表单定义、JSON 持久化）：滤镜串来自定义里的模板，{key} 换成同名参数值。
  // 行为对齐 filter.custom，只是模板与参数表是用户自己定义的。
  if (node.type.startsWith("custom.")) {
    const spec = def.compile;
    if (!spec) throw new Error(`自定义节点「${def.title}」缺少编译模板`);
    if (spec.template !== "filter")
      throw new Error(`自定义节点「${def.title}」的模板是「${spec.template}」，不能当处理节点用`);
    const src = first ?? Object.values(ins).flat()[0];
    if (!src) throw new Error(`自定义节点「${def.title}」没有接任何输入`);
    const chain = fillTemplate(String(spec.filter ?? ""), p);
    if (!chain) throw new Error(`自定义节点「${def.title}」的滤镜模板是空的`);
    const applies = spec.appliesTo ?? "video";
    const out: MRef = { ...src, copy: false };
    if ((applies === "video" || applies === "both") && src.v) {
      const vl = newLabel();
      parts.push(`${src.v}${chain}${vl}`);
      out.v = vl;
    }
    if ((applies === "audio" || applies === "both") && src.a) {
      const al = newLabel();
      parts.push(`${src.a}${chain}${al}`);
      out.a = al;
    }
    if (!out.v && !out.a) throw new Error(`自定义节点「${def.title}」没有可用的画面或声音输入`);
    return out;
  }

  switch (node.type) {
    case "filter.scale": {
      const w = Number(p.width ?? 1280);
      const h = Number(p.height ?? 720);
      return videoOnly(`scale=${w}:${h}`);
    }

    case "filter.crop": {
      const w = Number(p.w ?? 0);
      const h = Number(p.h ?? 0);
      return videoOnly(`crop=${w}:${h}:${Number(p.x ?? 0)}:${Number(p.y ?? 0)}`);
    }

    case "filter.rotate": {
      const chain = rotateChain(String(p.angle ?? "0"), String(p.flip ?? "none"));
      if (!chain) return { ...first! };
      return videoOnly(chain);
    }

    case "filter.pad": {
      const w = Number(p.w ?? 1920);
      const h = Number(p.h ?? 1080);
      const x = Number(p.x ?? 0);
      const y = Number(p.y ?? 0);
      const c = hexColor(String(p.color ?? "#000000"));
      return videoOnly(`pad=${w}:${h}:${x}:${y}:color=${c}`);
    }

    case "filter.fade": {
      const fi = Number(p.fadeIn ?? 0);
      const fo = Number(p.fadeOut ?? 0);
      const out: MRef = { ...first!, copy: false };
      if (first?.v) {
        const c: string[] = [];
        if (fi > 0) c.push(`fade=t=in:st=0:d=${fi}`);
        if (fo > 0) c.push(`fade=t=out:d=${fo}`);
        if (c.length) {
          const vl = newLabel();
          parts.push(`${first.v}${c.join(",")}${vl}`);
          out.v = vl;
        }
      }
      if (first?.a) {
        const c: string[] = [];
        if (fi > 0) c.push(`afade=t=in:st=0:d=${fi}`);
        if (fo > 0) c.push(`afade=t=out:d=${fo}`);
        if (c.length) {
          const al = newLabel();
          parts.push(`${first.a}${c.join(",")}${al}`);
          out.a = al;
        }
      }
      return out;
    }

    case "filter.eq": {
      const b = Number(p.brightness ?? 0);
      const con = Number(p.contrast ?? 1);
      const sat = Number(p.saturation ?? 1);
      const hue = Number(p.hue ?? 0);
      return videoOnly(`eq=brightness=${b}:contrast=${con}:saturation=${sat},hue=h=${hue}`);
    }

    case "filter.deinterlace": {
      const di = String(p.deint ?? "none");
      const dn = String(p.denoise ?? "none");
      let chain = "";
      if (di === "yadif") chain += "yadif=0:-1:0";
      else if (di === "bwdif") chain += "bwdif=0:-1:0";
      if (dn === "hqdn3d") chain += (chain ? "," : "") + "hqdn3d";
      else if (dn === "nlmeans") chain += (chain ? "," : "") + "nlmeans";
      if (!chain) return { ...first! };
      return videoOnly(chain);
    }

    case "filter.reverse": {
      const out: MRef = { ...first!, copy: false };
      if (first?.v) {
        const vl = newLabel();
        parts.push(`${first.v}reverse${vl}`);
        out.v = vl;
      }
      if (first?.a) {
        const al = newLabel();
        parts.push(`${first.a}areverse${al}`);
        out.a = al;
      }
      return out;
    }

    case "filter.subtitle": {
      const f = String(p.file ?? "").trim();
      if (!f) throw new Error("字幕节点还没选字幕文件");
      const mode = String(p.mode ?? "burn");
      // 软字幕：不烧进画面，而是把字幕文件作为一条独立字幕轨接到输出（保留可开关/可换语言）
      if (mode === "soft") {
        const ei = addInput(f);
        return { ...first!, sub: { ei, path: f }, copy: first?.copy };
      }
      const fs = Number(p.fontsize ?? 28);
      const fc = assColor(String(p.fontcolor ?? "#ffffff"));
      const mv = Number(p.margin ?? 20);
      const chain = `subtitles='${escFilter(f)}':force_style='FontSize=${fs},PrimaryColour=${fc},MarginV=${mv}'`;
      return videoOnly(chain);
    }

    case "filter.custom": {
      const chain = String(p.chain ?? "").trim();
      if (!chain) throw new Error("自定义滤镜节点还没填滤镜串");
      const applies = String(p.appliesTo ?? "video");
      const out: MRef = { ...first!, copy: false };
      if ((applies === "video" || applies === "both") && first?.v) {
        const vl = newLabel();
        parts.push(`${first.v}${chain}${vl}`);
        out.v = vl;
      }
      if ((applies === "audio" || applies === "both") && first?.a) {
        const al = newLabel();
        parts.push(`${first.a}${chain}${al}`);
        out.a = al;
      }
      if (!out.v && !out.a) throw new Error("自定义滤镜节点没有可用的画面或声音输入");
      return out;
    }

    case "filter.mask": {
      const x = Number(p.x ?? 0);
      const y = Number(p.y ?? 0);
      const w = Number(p.w ?? 1);
      const h = Number(p.h ?? 1);
      const mode = String(p.mode ?? "delogo");
      if (mode === "blur") {
        // 只糊一块区域：原图分两路，一路裁出区域糊掉再贴回去
        if (!first?.v) throw new Error("遮罩节点的输入里没有画面");
        const s = Math.max(1, Number(p.strength ?? 12));
        const bg = newLabel();
        const fg = newLabel();
        const blurred = newLabel();
        const out = newLabel();
        parts.push(`${first.v}split=2${bg}${fg}`);
        parts.push(`${fg}crop=${w}:${h}:${x}:${y},boxblur=${s}:1${blurred}`);
        parts.push(`${bg}${blurred}overlay=${x}:${y}${out}`);
        return { ...first, v: out, copy: false };
      }
      if (mode === "solid") {
        const c = hexColor(String(p.color ?? "#000000"));
        return videoOnly(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${c}:t=fill`);
      }
      return videoOnly(`delogo=x=${x}:y=${y}:w=${w}:h=${h}`);
    }

    case "filter.text_watermark": {
      const { x, y } = textXY(String(p.pos ?? "br"), Number(p.margin ?? 20));
      const text = escFilter(String(p.text ?? ""));
      let ff = escFilter(String(p.fontfile ?? ""));
      const fs = Number(p.fontsize ?? 36);
      const alpha = Number(p.alpha ?? 1);
      const fc = hexColor(String(p.fontcolor ?? "#ffffff")) + (alpha < 1 ? `@${alpha}` : "");
      // 斜体：仅英文字体有独立斜体文件，命中则替换为斜体字体文件
      if (p.italic) {
        const ITALIC_MAP: Record<string, string> = {
          "C:/Windows/Fonts/arial.ttf": "C:/Windows/Fonts/ariali.ttf",
          "C:/Windows/Fonts/times.ttf": "C:/Windows/Fonts/timesi.ttf",
        };
        if (ITALIC_MAP[ff]) ff = ITALIC_MAP[ff];
      }
      // 粗体：同色描边模拟加粗，对所有字体生效
      const bold = p.bold ? `:borderw=2:bordercolor=${fc}` : "";
      return videoOnly(`drawtext=text='${text}':fontfile='${ff}':fontcolor=${fc}:fontsize=${fs}${bold}:x=${x}:y=${y}`);
    }

    case "filter.trim": {
      if (!first) throw new Error("剪切节点没有输入");
      const s = Number(p.start ?? 0) || 0;
      const e = Number(p.end ?? 0) || 0;
      const range = e > s ? `start=${s}:end=${e}` : `start=${s}`;
      const out: MRef = { ...first, copy: false };
      if (first.v) {
        const vl = newLabel();
        parts.push(`${first.v}trim=${range},setpts=PTS-STARTPTS${vl}`);
        out.v = vl;
      }
      if (first.a) {
        const al = newLabel();
        parts.push(`${first.a}atrim=${range},asetpts=PTS-STARTPTS${al}`);
        out.a = al;
      }
      return out;
    }

    case "filter.speed": {
      if (!first) throw new Error("变速节点没有输入");
      const f = Number(p.factor ?? 1) || 1;
      const out: MRef = { ...first, copy: false };
      if (first.v) {
        const vl = newLabel();
        parts.push(`${first.v}setpts=PTS/${f}${vl}`);
        out.v = vl;
      }
      if (first.a) {
        const al = newLabel();
        parts.push(`${first.a}${atempoChain(f)}${al}`);
        out.a = al;
      }
      return out;
    }

    case "filter.volume": {
      if (!first?.a) throw new Error("音量节点的输入里没有声音");
      const mode = String(p.mode ?? "gain");
      const chain: string[] = [];
      if (mode === "loudnorm") {
        chain.push("loudnorm=I=-16:TP=-1.5:LRA=11");
      } else if (mode === "denoise") {
        chain.push("afftdn=nr=20");
      } else {
        const gain = Number(p.gain ?? 0);
        const fi = Number(p.fadeIn ?? 0);
        const fo = Number(p.fadeOut ?? 0);
        chain.push(`volume=${gain}dB`);
        if (fi > 0) chain.push(`afade=t=in:st=0:d=${fi}`);
        if (fo > 0) chain.push(`afade=t=out:d=${fo}`);
      }
      const al = newLabel();
      parts.push(`${first.a}${chain.join(",")}${al}`);
      return { ...first, a: al, copy: false };
    }

    case "filter.overlay": {
      const main = ins.main?.[0];
      const ov = ins.overlay?.[0];
      if (!main?.v) throw new Error("叠加节点需要接「主画面」");
      if (!ov?.v) throw new Error("叠加节点需要接「叠加层」（图片或视频）");
      const { x, y } = overlayXY(String(p.pos ?? "br"), Number(p.margin ?? 20), Number(p.x ?? 0), Number(p.y ?? 0));
      let ovRef = ov.v;
      const sc = Number(p.scale ?? 0);
      if (sc > 0) {
        const sl = newLabel();
        parts.push(`${ovRef}scale=iw*${sc}:-1${sl}`);
        ovRef = sl;
      }
      const op = Number(p.opacity ?? 1);
      if (op < 1) {
        const ol = newLabel();
        parts.push(`${ovRef}format=rgba,colorchannelmixer=aa=${op}${ol}`);
        ovRef = ol;
      }
      const out = newLabel();
      parts.push(`${main.v}${ovRef}overlay=x=${x}:y=${y}${out}`);
      return { v: out, a: main.a, sub: main?.sub, copy: false };
    }

    case "filter.concat": {
      const list = ins.in ?? [];
      if (list.length < 2) throw new Error("拼接节点至少要接 2 段视频");
      const withAudio = list.every((m) => !!m.a);
      // 统一分辨率到第一段，避免 concat 因尺寸不一致直接报错
      const vlabels: string[] = [];
      for (const m of list) {
        if (!m.v) throw new Error("拼接节点的某个输入没有画面");
        const nl = newLabel();
        parts.push(`${m.v}scale=iw:ih,setsar=1${nl}`);
        vlabels.push(nl);
      }
      const pairs = list.map((m, i) => (withAudio ? `${vlabels[i]}${m.a}` : vlabels[i])).join("");
      const vo = newLabel();
      if (withAudio) {
        const ao = newLabel();
        parts.push(`${pairs}concat=n=${list.length}:v=1:a=1${vo}${ao}`);
        return { v: vo, a: ao, sub: list.find((m) => m.sub)?.sub, copy: false };
      }
      parts.push(`${pairs}concat=n=${list.length}:v=1:a=0${vo}`);
      return { v: vo, sub: list.find((m) => m.sub)?.sub, copy: false };
    }

    case "filter.amix": {
      const list = ins.in ?? [];
      const withA = list.filter((m) => m.a);
      if (withA.length < 2) throw new Error("混音节点至少要接 2 路带声音的输入");
      const dur = String(p.duration ?? "first");
      const norm = p.normalize === false ? 0 : 1;
      const ao = newLabel();
      parts.push(
        `${withA.map((m) => m.a).join("")}amix=inputs=${withA.length}:duration=${dur}:normalize=${norm}${ao}`
      );
      const carrier = list.find((m) => m.v);
      return { v: carrier?.v, a: ao, still: carrier?.still, sub: carrier?.sub, copy: false };
    }

    // 编码设置：纯声明节点，不产生任何 filtergraph，只把编码意图挂到这路媒体上
    case "filter.encode": {
      if (!first) throw new Error("编码设置节点没有输入");
      const vcodec = String(p.vcodec ?? "libx264");
      return {
        ...first,
        enc: {
          vcodec,
          crf: p.crf === undefined || p.crf === null || p.crf === "" ? undefined : Number(p.crf),
          preset: String(p.preset ?? "medium"),
          acodec: String(p.acodec ?? "aac"),
          hwaccel: String(p.hwaccel ?? "none"),
        },
        // 选了 copy 就保留上游的可 copy 状态，否则明确要求重编码
        copy: vcodec === "copy" ? first.copy : false,
      };
    }

    // 输出格式：同样是纯声明节点，只决定容器
    case "output.format": {
      if (!first) throw new Error("输出格式节点没有输入");
      const container = String(p.container ?? "mp4");
      return {
        ...first,
        container,
        fmt: {
          container,
          faststart: p.faststart !== false,
          gifFps: Number(p.gifFps ?? 12) || 12,
          gifWidth: Number(p.gifWidth ?? 0) || 0,
          pixelFormat: String(p.pixelFormat ?? "").trim(),
        },
        copy: first.copy,
      };
    }

    case "filter.remux": {
      if (!first) throw new Error("换封装节点没有输入");
      return {
        ...first,
        copy: first.copy !== false,
        container: String(p.container ?? "mp4"),
        faststart: p.faststart !== false,
      };
    }

    default:
      throw new Error(`暂不支持的处理节点类型：${node.type}`);
  }
}

/** 把模板里的 {key} 换成节点参数值（值按 filter 串转义，避免路径里的 : \ ' 破坏语法） */
function fillTemplate(tpl: string, params: Record<string, unknown>): string {
  return tpl.replace(/\{(\w+)\}/g, (_m, k: string) => escFilter(String(params[k] ?? ""))).trim();
}

/** 旋转 + 镜像 → filter 链；返回空串表示什么都不用做 */
function rotateChain(angle: string, flip: string): string {
  const c: string[] = [];
  if (angle === "90") c.push("transpose=1");
  else if (angle === "270") c.push("transpose=2");
  else if (angle === "180") c.push("transpose=1", "transpose=1");
  if (flip === "h") c.push("hflip");
  else if (flip === "v") c.push("vflip");
  return c.join(",");
}

function overlayXY(pos: string, margin: number, x: number, y: number): { x: string; y: string } {
  switch (pos) {
    case "tl":
      return { x: String(margin), y: String(margin) };
    case "tr":
      return { x: `W-w-${margin}`, y: String(margin) };
    case "bl":
      return { x: String(margin), y: `H-h-${margin}` };
    case "br":
      return { x: `W-w-${margin}`, y: `H-h-${margin}` };
    case "center":
      return { x: "(W-w)/2", y: "(H-h)/2" };
    default:
      return { x: String(x), y: String(y) };
  }
}

function textXY(pos: string, margin: number): { x: string; y: string } {
  switch (pos) {
    case "tl":
      return { x: String(margin), y: String(margin) };
    case "tr":
      return { x: `W-text_w-${margin}`, y: String(margin) };
    case "bl":
      return { x: String(margin), y: `H-text_h-${margin}` };
    case "br":
      return { x: `W-text_w-${margin}`, y: `H-text_h-${margin}` };
    case "center":
      return { x: "(W-text_w)/2", y: "(H-text_h)/2" };
    default:
      return { x: String(margin), y: String(margin) };
  }
}

/** 转义 filter 内字符串值（路径/文字里可能含 : \ ' [ ]） */
function escFilter(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/:/g, "\\:")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

/** 把 <input type=color> 的 #RRGGBB 转成 ffmpeg 接受的 0xRRGGBB */
function hexColor(s: string): string {
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return `0x${s.slice(1)}`;
  return s;
}

/** #RRGGBB → ASS 字幕颜色 &HBBGGRR&（字幕滤镜用） */
function assColor(s: string): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(s);
  if (!m) return "&HFFFFFF&";
  const r = s.slice(1, 3);
  const g = s.slice(3, 5);
  const b = s.slice(5, 7);
  return `&H${b}${g}${r}&`;
}

/** 生成 atempo 链式（单次只支持 0.5~2，超出范围拆成多级） */
function atempoChain(rate: number): string {
  const parts: number[] = [];
  let r = rate;
  while (r > 2) {
    parts.push(2);
    r /= 2;
  }
  while (r < 0.5) {
    parts.push(0.5);
    r /= 0.5;
  }
  parts.push(Number(r.toFixed(4)));
  return parts.map((pp) => `atempo=${pp}`).join(",");
}

// ── 输出节点 ────────────────────────────────────────────────────────────

interface SinkSpec {
  videoRef?: string;
  audioRef?: string;
  still?: boolean;
  path: string;
  args: string[];
  /** 软字幕轨：extraInputs 下标，最终输入索引在拓扑结束后换算 */
  subEI?: number;
}

/** 输出为静态图片的容器扩展名（写这些扩展名 = 想要一张图，而不是一段视频） */
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"]);

/** 纯音频容器扩展名（自定义输出节点据此自动切成只出声音） */
const AUDIO_EXTS = new Set(["mp3", "aac", "m4a", "wav", "flac", "ogg", "opus"]);

export type OutKind = "video" | "silent-video" | "audio" | "image" | "still-video" | "gif" | "none";

export interface OutputDesc {
  kind: OutKind;
  /** 面板上展示给用户的一句话：「将输出：xxx」 */
  label: string;
  /** 配置有矛盾时的告警（不阻断编译，仅提示） */
  warn?: string;
}

/**
 * 在多路输入里挑出「画面」和「声音」。
 * 声音优先取**只有声音没有画面**的那一路（说明用户是特意接了一条音轨来替换），
 * 否则就跟着画面那一路走。这条规则让「视频 + 单独音频 → 输出」符合直觉。
 */
export function pickAV<T extends { v?: unknown; a?: unknown }>(feed: T[]): { vin?: T; ain?: T } {
  const vin = feed.find((m) => m.v);
  const ain = feed.find((m) => m.a && !m.v) ?? feed.find((m) => m.a);
  return { vin, ain };
}

/** 取输出文件的扩展名（小写，不含点）。手动路径取路径尾部，其余取 ext 参数 */
export function outExtOf(sink: GraphNode, containerOverride?: string): string {
  const p = sink.params;
  // 自定义输出节点：优先用 ext 参数，留空就从 path 尾部推
  if (sink.type.startsWith("custom.")) {
    const e = String(p.ext ?? "").trim().replace(/^\./, "");
    if (e) return e.toLowerCase();
    const m = /\.([A-Za-z0-9]+)\s*$/.exec(String(p.path ?? ""));
    return (m?.[1] ?? "mp4").toLowerCase();
  }
  // 拆分式输出：ext 参数留空时自动跟随上游「输出格式」节点的容器
  if (sink.type === "output.path") {
    const e = String(p.ext ?? "").trim().replace(/^\./, "");
    if (e) return e.toLowerCase();
    if (containerOverride) return containerOverride.toLowerCase();
    if (String(p.naming ?? "source") === "manual") {
      const m = /\.([A-Za-z0-9]+)\s*$/.exec(String(p.path ?? ""));
      if (m) return m[1].toLowerCase();
    }
    return "mp4";
  }
  if (containerOverride) return containerOverride.toLowerCase();
  if (String(p.naming ?? "manual") === "manual") {
    const m = /\.([A-Za-z0-9]+)\s*$/.exec(String(p.path ?? ""));
    return (m?.[1] ?? "mp4").toLowerCase();
  }
  return String(p.ext ?? "mp4").toLowerCase().replace(/^\./, "");
}

/** 纯结构推断：不需要文件路径，供属性面板实时显示「将输出什么」 */
export interface Shape {
  v: boolean;
  /** true=有音轨；false=确认无音轨；null=源文件尚未探测完，音轨情况未知 */
  a: boolean | null;
  still: boolean;
  copy: boolean;
  container?: string;
  /** 上游「编码设置」节点声明的编码意图（拆分式输出用，面板据此判断丢画面/丢声音） */
  enc?: { vcodec?: string; acodec?: string };
}

export function inferShapes(graph: Graph): Map<string, Shape> {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const out = new Map<string, Shape>();
  const inlets = (nodeId: string, portId: string): Shape[] =>
    graph.edges
      .filter((e) => e.to === nodeId && e.toPort === portId)
      .map((e) => out.get(portKey(e.from, e.fromPort)))
      .filter((s): s is Shape => !!s);

  for (const node of topo(graph, byId)) {
    const cat = categoryOf(node.type);
    const key = portKey(node.id, "out");
    if (cat === "source") {
      const up = inlets(node.id, "in");
      if (up.length) out.set(key, up[0]);
      else if (node.type === "source.image") out.set(key, { v: true, a: false, still: true, copy: true });
      else if (node.type === "source.audio") out.set(key, { v: false, a: true, still: false, copy: true });
      else if (node.type === "iterator.match") {
        // 匹配源输出口是 video / audio（不是 out）：按端口分别登记形状，
        // 否则输出横幅按 e.fromPort="video" 去查会查不到，误报「还没接任何输入」。
        out.set(portKey(node.id, "video"), { v: true, a: false, still: false, copy: true });
        out.set(portKey(node.id, "audio"), { v: false, a: true, still: false, copy: true });
      } else
        // 探测结果三态：true=有音轨 / false=确认无 / null=还没探测完（此时横幅应显示"探测中"而非"无声"）
        out.set(key, {
          v: true,
          a: node.params.hasAudio === true ? true : node.params.hasAudio === false ? false : null,
          still: false,
          copy: true,
        });
      continue;
    }
    if (cat === "process") {
      const def = getNodeDef(node.type);
      const ins: Record<string, Shape[]> = {};
      for (const port of def.inputs) ins[port.id] = inlets(node.id, port.id);
      if (node.type === "filter.split") {
        const first = ins.in?.[0] ?? ins.v?.[0];
        if (first) {
          if (first.v) out.set(portKey(node.id, "v"), { ...first, copy: false });
          if (first.a) out.set(portKey(node.id, "a"), { ...first, copy: false });
        }
        continue;
      }
      // 自定义节点的输入端口名由用户自定，取不到 in/main 时就用第一路接进来的流
      const first = ins.in?.[0] ?? ins.main?.[0] ?? (node.type.startsWith("custom.") ? Object.values(ins).flat()[0] : undefined);
      if (!first) continue;
      if (node.type === "filter.concat") {
        const list = ins.in ?? [];
        out.set(key, { v: true, a: list.length > 0 && list.every((s) => s.a), still: false, copy: false });
      } else if (node.type === "filter.amix") {
        const carrier = (ins.in ?? []).find((s) => s.v);
        out.set(key, { v: !!carrier, a: true, still: !!carrier?.still, copy: false });
      } else if (node.type === "filter.overlay") {
        const main = ins.main?.[0];
        out.set(key, { v: true, a: !!main?.a, still: !!main?.still, copy: false });
      } else if (node.type === "filter.remux") {
        out.set(key, { ...first, container: String(node.params.container ?? "mp4") });
      } else if (node.type === "filter.encode") {
        const vcodec = String(node.params.vcodec ?? "libx264");
        out.set(key, {
          ...first,
          enc: { vcodec, acodec: String(node.params.acodec ?? "aac") },
          copy: vcodec === "copy" ? first.copy : false,
        });
      } else if (node.type === "output.format") {
        out.set(key, { ...first, container: String(node.params.container ?? "mp4"), copy: first.copy });
      } else {
        out.set(key, { ...first, copy: false });
      }
      continue;
    }
    const feed = inlets(node.id, "in");
    out.set(key, {
      v: feed.some((s) => s.v),
      a: feed.some((s) => s.a),
      still: feed.find((s) => s.v)?.still ?? false,
      copy: false,
      container: feed.find((s) => s.container)?.container,
    });
  }
  return out;
}

/**
 * 推断输出节点的实际产物。**编译器与属性面板共用同一份判定**，
 * 所以面板上写的就是实际会跑出来的东西，不存在"声明与行为不一致"。
 */
export function describeOutput(sink: GraphNode, graph: Graph, shapes?: Map<string, Shape>): OutputDesc {
  const sp = shapes ?? inferShapes(graph);
  const feed = graph.edges
    .filter((e) => e.to === sink.id && e.toPort === "in")
    .map((e) => sp.get(portKey(e.from, e.fromPort)))
    .filter((s): s is Shape => !!s);

  // 拆分式输出（output.path）的编码意图来自上游「编码设置」节点；legacy sink.file 仍读自己的参数
  const split = sink.type === "output.path";
  const upEnc = feed.find((s) => s.enc)?.enc;
  const vcodec = split ? String(upEnc?.vcodec ?? "libx264") : String(sink.params.vcodec ?? "libx264");
  const acodecSel = split ? String(upEnc?.acodec ?? "aac") : String(sink.params.acodec ?? "aac");
  // 自定义输出节点填的是纯音频扩展名时编译器会自动丢画面，面板保持同一判定
  const audioOnlyExt =
    sink.type.startsWith("custom.") && AUDIO_EXTS.has(outExtOf(sink, feed.find((s) => s.container)?.container));
  const vdrop = vcodec === "none" || audioOnlyExt;
  const hasV = feed.some((s) => s.v) && !vdrop;
  const hasA = feed.some((s) => s.a === true);
  // 任一上游音轨仍是 null（未探测完）→ 整体音轨状态未知，横幅不应武断报"无声"
  const audioUnknown = hasV && feed.some((s) => s.a === null);
  const still = feed.find((s) => s.v)?.still ?? false;
  const container = feed.find((s) => s.container)?.container;
  const canCopy = feed.find((s) => s.v)?.copy ?? false;
  const muted = acodecSel === "none";
  const ext = outExtOf(sink, container);
  const frameSeq = sink.params.frameSeq === true;

  if (!hasV && !hasA) return { kind: "none", label: vdrop ? "丢弃了画面，但输入里没有声音" : "还没接任何输入" };

  if (ext === "gif") {
    if (!hasV) return { kind: "none", label: "导出 GIF 需要画面输入" };
    return { kind: "gif", label: "GIF 动图" };
  }

  if (hasV && IMAGE_EXTS.has(ext)) {
    if (frameSeq)
      return {
        kind: "image",
        label: `逐帧序列 (.${ext}，xxx_0001…)`,
        warn: hasA ? "输出是图片序列，声音会被忽略" : undefined,
      };
    return {
      kind: "image",
      label: `单帧图片 (.${ext})`,
      warn: hasA ? "输出是图片格式，声音会被忽略" : undefined,
    };
  }

  if (hasV && still) {
    if (hasA && !muted) return { kind: "still-video", label: `静止画面 + 声音 (.${ext}，与音频等长)` };
    const dur = Number(sink.params.stillDur ?? 5) || 5;
    return { kind: "still-video", label: `静止画面视频 (.${ext}，${dur} 秒)` };
  }

  if (hasV) {
    if (muted || !hasA) {
      if (audioUnknown)
        return {
          kind: "silent-video",
          label: `视频 (.${ext}) · 音轨探测中…`,
          warn: "正在探测源文件是否含音轨，稍候面板会自动更新",
        };
      return { kind: "silent-video", label: `视频（不含音轨）(.${ext})` };
    }
    return {
      kind: "video",
      label: `视频 + 声音 (.${ext})`,
      warn: container && !canCopy ? "链路上有画面处理，无法 copy，换封装节点只生效于容器格式" : undefined,
    };
  }

  return {
    kind: "audio",
    label: `纯音频 (.${ext})`,
    warn: muted ? "音频编码设成了「丢弃音频」，将不会产出任何内容" : undefined,
  };
}

function buildOutput(
  sink: GraphNode,
  feed: MRef[],
  graph: Graph,
  byId: Map<string, GraphNode>,
  sources: GraphNode[],
  parts: string[],
  newLabel: () => string
): SinkSpec {
  const p = sink.params;
  // legacy = 老的「编码与输出」一体节点，编码/格式全读自己的参数（保持行为不变）；
  // 拆分式 output.path 则从上游 MRef 上带来的 enc / fmt 意图里取。
  const legacy = sink.type !== "output.path";
  const { vin, ain } = pickAV(feed);
  if (!vin?.v && !ain?.a) throw new Error("输出节点还没接任何输入");

  // 软字幕轨（来自 filter.subtitle 的 soft 模式）：记为额外输入，统一在末尾换算成真实序号
  const sub = feed.find((m) => m.sub)?.sub;
  const subEI = sub?.ei;

  const enc = feed.find((m) => m.enc)?.enc;
  const fmt = feed.find((m) => m.fmt)?.fmt;
  const container = legacy
    ? feed.find((m) => m.container)?.container
    : fmt?.container ?? feed.find((m) => m.container)?.container;

  let vcodec = legacy ? String(p.vcodec ?? "libx264") : String(enc?.vcodec ?? "libx264");
  let acodec = legacy ? String(p.acodec ?? "aac") : String(enc?.acodec ?? "aac");
  const crf = legacy ? p.crf : enc?.crf;
  const preset = legacy ? p.preset : enc?.preset;
  const pixFmt = legacy ? "" : String(fmt?.pixelFormat ?? "").trim();
  const gifFps = Number((legacy ? p.gifFps : fmt?.gifFps) ?? 12) || 12;
  const gifWidth = Number((legacy ? p.gifWidth : fmt?.gifWidth) ?? 0) || 0;

  // 自定义输出节点：只有 path + ext 两个参数，默认 libx264/aac；
  // ext 是纯音频格式时自动改成只出声音，不然 .mp3 配 libx264 必然跑失败。
  const customSink = sink.type.startsWith("custom.");
  const ext = outExtOf(sink, container);
  if (customSink && AUDIO_EXTS.has(ext)) {
    vcodec = "none";
    if (acodec === "aac" && ext === "mp3") acodec = "libmp3lame";
  }
  const path = resolveOutPath(sink, graph, sources, byId, customSink ? ext : legacy ? container : ext);
  const muted = acodec === "none";
  const vdrop = vcodec === "none";
  const args: string[] = [];

  // GIF 动图：两次调色板法（palettegen + paletteuse），无声音
  if (ext === "gif") {
    if (!vin?.v) throw new Error("导出 GIF 需要至少一路画面输入");
    const scale = gifWidth > 0 ? `scale=${gifWidth}:-1:flags=lanczos` : `scale=-1:-1:flags=lanczos`;
    const b = newLabel();
    const ps = newLabel();
    const pal = newLabel();
    const out = newLabel();
    parts.push(`${vin.v}fps=${gifFps},${scale},split${b}${ps}`);
    parts.push(`${b}palettegen${pal}`);
    parts.push(`${ps}${pal}paletteuse${out}`);
    return { videoRef: out, path, args: legacy ? [] : ["-c:v", "gif", "-an"] };
  }

  // 换封装：整条链没有画面滤镜时才能真 copy
  const remuxCopy = !!container && vin?.copy === true && !vdrop;

  // 纯音频输出（没有画面，或用户显式选了「丢弃画面」）
  if (!vin?.v || vdrop) {
    if (muted) throw new Error("纯音频输出的「音频编码」不能设成「丢弃音频」");
    if (!ain?.a) throw new Error("选了「丢弃画面」，但输入里没有声音");
    args.push("-vn");
    pushAudioArgs(args, acodec, ain.a);
    return { audioRef: ain.a, path, args };
  }

  // 单帧图片 / 逐帧序列
  if (IMAGE_EXTS.has(ext)) {
    if (p.frameSeq === true) {
      // 逐帧序列：保留所有帧，路径插入 _%03d 交给 image2 复用器
      const seqPath = path.replace(/(\.[^.\\/]+)$/, "_%03d$1");
      return { videoRef: vin.v, path: seqPath, args: ["-an"] };
    }
    args.push("-frames:v", "1", "-an");
    return { videoRef: vin.v, path, args };
  }

  // 静止图片 → 视频：必须 loop 成连续帧，且一定要有收尾条件
  let vref = vin.v;
  if (vin.still) {
    const l = newLabel();
    // 图片尺寸常为奇数（如 2502x3753），libx264 要求宽高都能被 2 整除，否则直接报错
    // "height not divisible by 2" 导致 0 字节失败。这里先 scale 到偶数，与源图视觉一致。
    parts.push(`${vref}loop=loop=-1:size=1:start=0,scale=trunc(iw/2)*2:trunc(ih/2)*2,setpts=PTS-STARTPTS${l}`);
    vref = l;
  }

  if (remuxCopy) {
    const fsOk = legacy ? feed.find((m) => m.faststart)?.faststart !== false : fmt?.faststart !== false;
    args.push("-c", "copy");
    if ((ext === "mp4" || ext === "mov") && fsOk) args.push("-movflags", "+faststart");
    // 软字幕轨：mp4/mov 用 mov_text 封装，其余格式直接 copy
    if (subEI !== undefined) args.push("-c:s", ext === "mp4" || ext === "mov" ? "mov_text" : "copy");
    return { videoRef: vref, audioRef: muted ? undefined : ain?.a, still: vin.still, path, args, subEI };
  }

  pushVideoArgs(args, { vcodec, crf, preset, pixFmt }, ext, legacy ? true : fmt?.faststart !== false);
  let audioRef: string | undefined;
  if (muted || !ain?.a) {
    args.push("-an");
  } else {
    pushAudioArgs(args, acodec, ain.a);
    audioRef = ain.a;
  }
  if (vin.still) {
    if (audioRef) {
      // 静止画面 + 声音：优先用探测到的音频时长精确截断。
      // 否则 -shortest 会按 lossy 音频（mp3/aac 等）解封装报的「含编码填充」时长截断，
      // 多出一段与真实音频等长的静音尾巴（短音频尤其明显，观感像时长翻倍）。
      const ad = Number((ain as MRef | undefined)?.duration);
      if (Number.isFinite(ad) && ad > 0) args.push("-t", ad.toFixed(3));
      args.push("-shortest");
    } else args.push("-t", String(Number(p.stillDur ?? 5) || 5));
  }
  if (subEI !== undefined) args.push("-c:s", ext === "mp4" || ext === "mov" ? "mov_text" : "copy");
  return { videoRef: vref, audioRef, still: vin.still, path, args, subEI };
}

interface EncodeCfg {
  vcodec: string;
  crf?: unknown;
  preset?: unknown;
  /** 仅拆分式「输出格式」节点会给，软编时追加 -pix_fmt */
  pixFmt?: string;
}

function pushVideoArgs(args: string[], cfg: EncodeCfg, ext: string, faststart: boolean) {
  const vcodec = cfg.vcodec;
  if (vcodec === "copy") {
    args.push("-c:v", "copy");
    return;
  }
  args.push("-c:v", vcodec);
  const isHw = /nvenc|qsv|amf|videotoolbox|vaapi/.test(vcodec);
  if (isHw) {
    // 硬件编码器不认 crf，用 cq/global_quality 表达画质
    const q = Number(cfg.crf ?? 23);
    if (vcodec.includes("nvenc")) args.push("-cq", String(q), "-pix_fmt", "yuv420p");
    else if (vcodec.includes("qsv")) args.push("-global_quality", String(q), "-pix_fmt", "nv12");
    else if (vcodec.includes("amf")) args.push("-qp_i", String(q), "-qp_p", String(q), "-pix_fmt", "yuv420p");
    else args.push("-q:v", String(q));
  } else {
    if (cfg.crf !== undefined && cfg.crf !== null && cfg.crf !== "") args.push("-crf", String(cfg.crf));
    if (cfg.preset) args.push("-preset", String(cfg.preset));
    if (cfg.pixFmt) args.push("-pix_fmt", cfg.pixFmt);
  }
  if (faststart && (ext === "mp4" || ext === "mov")) args.push("-movflags", "+faststart");
}

/** 音频编码：filter 输出的音频流不可 copy，需强制重编码（aac） */
function pushAudioArgs(args: string[], acodec: string, audioRef: string) {
  const fromFilter = /^\[p\d+/.test(audioRef);
  if (acodec === "copy" && !fromFilter) args.push("-c:a", "copy");
  else args.push("-c:a", acodec === "copy" ? "aac" : acodec);
}

/** 按命名方式解析真实输出路径：手动 / 源目录同名 / 规则模板 */
function resolveOutPath(
  sink: GraphNode,
  graph: Graph,
  sources: GraphNode[],
  byId: Map<string, GraphNode>,
  containerOverride?: string
): string {
  const p = sink.params;
  const naming = String(p.naming ?? "manual");
  const srcPath = traceSourcePath(graph, byId, sink.id, sources);
  const sepAt = srcPath ? Math.max(srcPath.lastIndexOf("/"), srcPath.lastIndexOf("\\")) : -1;
  const srcDir = sepAt >= 0 ? srcPath!.slice(0, sepAt) : "";

  if (naming === "manual") {
    let out = String(p.path ?? "output.mp4").trim() || "output.mp4";
    if (containerOverride) out = out.replace(/\.[^.\\/]*$/, "") + "." + containerOverride;
    // 相对路径落到源文件旁边：写在 exe 目录往往没有写权限，任务会静默失败
    if (!/^[a-zA-Z]:[\\/]/.test(out) && !out.startsWith("/") && !out.startsWith("\\\\")) {
      if (srcDir) return `${srcDir}/${out.replace(/^[.\\/]+/, "")}`;
    }
    return out;
  }

  if (!srcPath) throw new Error("命名方式选了「源目录/规则」，需要链路上至少有一个文件源");
  const base0 = srcPath.split(/[\\/]/).pop() || "output";
  const base = base0.replace(/\.[^.]+$/, "");
  const dir = srcDir || ".";
  const suffix = String(p.suffix ?? "");
  const ext = (containerOverride ?? String(p.ext ?? "mp4")).replace(/^\./, "");

  if (naming === "source") return `${dir}/${base}${suffix}.${ext}`;

  const rule = String(p.rule ?? "{source}{suffix}{seq}");
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const seqStartRaw = p.seqStart !== undefined ? Number(p.seqStart) : p.seq ? Number(p.seq) : 1;
  const seqPad = Number(p.seqPad ?? 0);
  const seqVal = String(seqStartRaw).padStart(seqPad || 1, "0");
  const filled = rule
    .split("{source}").join(base)
    .split("{suffix}").join(suffix)
    .split("{seq}").join(seqVal)
    .split("{date}").join(date)
    .split("{time}").join(time)
    .split("{datetime}").join(`${date}${time}`)
    .split("{ext}").join(ext);
  return `${dir}/${filled}.${ext}`;
}

/** 从某节点沿输入边一路回溯，找到第一个带路径的源文件 */
export function traceSourcePath(
  graph: Graph,
  byId: Map<string, GraphNode>,
  startId: string,
  sources: GraphNode[]
): string | null {
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length) {
    const cur = stack.shift()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const node = byId.get(cur);
    if (!node) continue;
    if (cur !== startId && categoryOf(node.type) === "source") {
      const pth = String(node.params.path ?? "").trim();
      if (pth) return pth;
    }
    for (const e of graph.edges.filter((ed) => ed.to === cur)) stack.push(e.from);
  }
  void sources;
  return null;
}

/** 把 job 拼成可直接 spawn 的 argv（用于命令预览；真实执行由 Rust 端再拼一次） */
export function jobToArgs(job: FFmpegJob): string[] {
  const argv: string[] = [];
  if (job.preArgs) argv.push(...job.preArgs);
  for (const f of job.inputs) argv.push("-i", f);
  if (job.filterComplex) argv.push("-filter_complex", job.filterComplex);
  for (const o of job.outputs) {
    for (const m of o.maps) argv.push("-map", m);
    argv.push(...o.args);
    argv.push(o.path);
  }
  return argv;
}

/**
 * 给属性面板用的「选中节点所在链路的 ffmpeg 命令」预览。
 * 一个节点本身不产生命令，命令属于整条连通分量，所以这里编译的是该节点所在的连通分量：
 *   - 没连到输出节点 → 返回 note，提示先接输出端；
 *   - 含迭代源 → 展开第一个文件预览（其余同构）；
 *   - 编译报错（缺文件 / 参数矛盾等）→ 返回 error，直接把原因显示出来。
 */
export interface CommandPreview {
  command?: string;
  note?: string;
  error?: string;
}

/**
 * 单节点片段预览：只展示「此节点自己贡献的 ffmpeg 片段」，而不是整条链路命令。
 * 单个节点本身不产出独立命令，所以片段是它写给 ffmpeg 的那部分参数/滤镜（仅供理解，不能单独运行）。
 */
export interface NodeFragment {
  fragment?: string;
  note?: string;
  error?: string;
}

/**
 * 编译「选中节点所在连通分量」：复用整图逻辑（含迭代源展开），返回 job / argv / 迭代文件数。
 * 供「整条命令预览」与「单节点片段预览」共用，避免两套编译逻辑漂移。
 */
function compileConnected(
  graph: Graph,
  nodeId: string
): { job: FFmpegJob; argv: string[]; count: number } | { note: string } | { error: string } {
  const comp = connectedComponents(graph).find((c) => c.nodes.some((n) => n.id === nodeId));
  if (!comp) return { error: "找不到该节点所在的链路" };
  if (!comp.nodes.some((n) => categoryOf(n.type) === "output"))
    return { note: "该节点所在的链路还没连到输出节点，接上「输出端」后即可预览" };
  const graphs = expandIterators(comp);
  if (graphs.length === 0) return { error: "迭代源还没有选择文件" };
  try {
    const job = compileGraph(graphs[0]);
    const argv = jobToArgs(job);
    return { job, argv, count: graphs.length };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export function previewCommandForNode(graph: Graph, nodeId: string): CommandPreview {
  const r = compileConnected(graph, nodeId);
  if ("error" in r) return { error: r.error };
  if ("note" in r) return { note: r.note };
  const text = ["ffmpeg -y", ...r.argv.map((a) => (a.includes(" ") ? `"${a}"` : a))].join("\n  ");
  return r.count > 1 ? { command: text, note: `迭代源共 ${r.count} 个文件，以下是第 1 个的命令` } : { command: text };
}

/** 处理节点 → 它贡献的滤镜 / 参数片段 */
function filterFragment(node: GraphNode, def: ReturnType<typeof getNodeDef>): NodeFragment {
  const p = node.params;
  const num = (k: string, d: number) => (p[k] === undefined || p[k] === null || p[k] === "" ? d : Number(p[k]));
  switch (node.type) {
    case "filter.encode": {
      const vcodec = String(p.vcodec ?? "libx264");
      const parts = [`-c:v ${vcodec === "copy" ? "copy" : vcodec}`];
      if (vcodec !== "copy" && vcodec !== "none") {
        if (p.crf !== undefined && p.crf !== "" && p.crf !== null) parts.push(`-crf ${p.crf}`);
        if (p.preset) parts.push(`-preset ${p.preset}`);
      }
      const acodec = String(p.acodec ?? "aac");
      if (acodec !== "none") parts.push(`-c:a ${acodec}`);
      const hw = String(p.hwaccel ?? "none");
      if (hw !== "none") parts.push(`(输入 -hwaccel ${hw})`);
      return { fragment: parts.join(" "), note: "编码设置：作用于输出段的编码参数" };
    }
    case "output.format": {
      const c = String(p.container ?? "mp4");
      if (c === "gif") {
        const fps = num("gifFps", 12);
        return { fragment: `-f gif -an${fps ? ` (fps=${fps})` : ""}`, note: "GIF 动图：无声音" };
      }
      const parts = [`-f ${c}`];
      if (p.faststart !== false) parts.push("+faststart");
      if (p.pixelFormat) parts.push(`-pix_fmt ${p.pixelFormat}`);
      return { fragment: parts.join(" "), note: "输出格式：作用于输出段的容器/格式参数" };
    }
    case "filter.remux":
      return { fragment: "-c copy", note: "换封装：不重编码，仅换容器（链路无画面处理时生效）" };
    case "filter.scale":
      return { fragment: `scale=${num("width", 1280)}:${num("height", 720)}`, note: "滤镜：缩放分辨率" };
    case "filter.crop":
      return { fragment: `crop=${num("w", 0)}:${num("h", 0)}:${num("x", 0)}:${num("y", 0)}`, note: "滤镜：裁剪" };
    case "filter.rotate": {
      const c = rotateChain(String(p.angle ?? "0"), String(p.flip ?? "none"));
      return { fragment: c || "(无操作)", note: "滤镜：旋转 / 镜像" };
    }
    case "filter.pad":
      return { fragment: `pad=${num("w", 1920)}:${num("h", 1080)}:${num("x", 0)}:${num("y", 0)}:color=${hexColor(String(p.color ?? "#000000"))}`, note: "滤镜：加黑边 / 画布" };
    case "filter.fade": {
      const fi = num("fadeIn", 0), fo = num("fadeOut", 0);
      const c: string[] = [];
      if (fi > 0) c.push(`fade=t=in:st=0:d=${fi}`);
      if (fo > 0) c.push(`fade=t=out:d=${fo}`);
      return { fragment: c.join(",") || "(无操作)", note: "滤镜：淡入 / 淡出" };
    }
    case "filter.eq":
      return { fragment: `eq=brightness=${p.brightness ?? 0}:contrast=${p.contrast ?? 1}:saturation=${p.saturation ?? 1},hue=h=${p.hue ?? 0}`, note: "滤镜：色彩 / 亮度" };
    case "filter.deinterlace": {
      const di = String(p.deint ?? "none"), dn = String(p.denoise ?? "none");
      const c: string[] = [];
      if (di === "yadif") c.push("yadif");
      else if (di === "bwdif") c.push("bwdif");
      if (dn === "hqdn3d") c.push("hqdn3d");
      else if (dn === "nlmeans") c.push("nlmeans");
      return { fragment: c.join(",") || "(无操作)", note: "滤镜：去隔行 / 降噪" };
    }
    case "filter.reverse":
      return { fragment: "reverse / areverse", note: "滤镜：倒放（音视频均反转）" };
    case "filter.subtitle": {
      const m = String(p.mode ?? "burn");
      if (m === "soft") return { fragment: `-i "<字幕文件>" (-c:s mov_text)`, note: "软字幕：作为独立字幕轨，不烧进画面" };
      return { fragment: `subtitles='${escFilter(String(p.file ?? ""))}'`, note: "滤镜：硬烧字幕" };
    }
    case "filter.custom":
      return { fragment: String(p.chain ?? "") || "(未填滤镜串)", note: "自定义滤镜串（参与 -filter_complex）" };
    case "filter.mask":
      return { fragment: `mask(${p.mode ?? "delogo"})`, note: "滤镜：遮罩 / 去水印 / 模糊区域" };
    case "filter.text_watermark":
      return { fragment: `drawtext='${escFilter(String(p.text ?? ""))}'`, note: "滤镜：文字水印" };
    case "filter.trim": {
      const s = num("start", 0), e = num("end", 0);
      return { fragment: `trim=start=${s}${e > s ? `:end=${e}` : ""}`, note: "滤镜：时间剪切" };
    }
    case "filter.speed": {
      const f = num("factor", 1);
      return { fragment: `setpts=PTS/${f}`, note: "滤镜：变速（音频同步 atempo）" };
    }
    case "filter.volume": {
      const m = String(p.mode ?? "gain");
      if (m === "loudnorm") return { fragment: "loudnorm", note: "滤镜：响度归一化" };
      if (m === "denoise") return { fragment: "afftdn", note: "滤镜：降噪" };
      const g = num("gain", 0);
      return { fragment: `volume=${g}dB`, note: "滤镜：音量增益" };
    }
    case "filter.overlay":
      return { fragment: "overlay(...)", note: "滤镜：叠加合成（主画面 + 叠加层，多输入）" };
    case "filter.concat":
      return { fragment: "concat(...)", note: "滤镜：拼接多段（多输入）" };
    case "filter.amix":
      return { fragment: "amix(...)", note: "滤镜：混音（多输入）" };
    case "filter.split":
      return { fragment: "split", note: "分离音视频为两路" };
    default:
      if (node.type.startsWith("custom.")) {
        const spec = def.compile;
        if (spec?.template === "filter") return { fragment: fillTemplate(String(spec.filter ?? ""), p) || "(未填模板)", note: "自定义节点：滤镜串" };
        if (spec?.template === "source") return { fragment: `-i "<自定义源文件>"`, note: "自定义节点：源" };
        if (spec?.template === "output") return { fragment: "-map ... <自定义输出>", note: "自定义节点：输出" };
        return { fragment: "(自定义节点)", note: "节点本身不产生独立命令" };
      }
      return { fragment: "(处理节点)", note: "该节点参与 -filter_complex，本身不产生独立命令" };
  }
}

export function nodeFragment(graph: Graph, nodeId: string): NodeFragment {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const node = byId.get(nodeId);
  if (!node) return { error: "找不到该节点" };
  const def = getNodeDef(node.type);
  const cat = categoryOf(node.type);
  const p = node.params;

  if (cat === "source") {
    // 串联中间节点：上游 sink 已把流写进本节点输入口，不产生独立 -i
    if (graph.edges.some((e) => e.to === node.id && e.toPort === "in"))
      return { fragment: "(串联节点，复用上游流，无独立 -i)", note: "串联场景下此节点不产生独立输入" };
    // 迭代源 / 匹配源：文件存在 files 而非 path，先单独处理，否则会误报「还没选文件」
    if (node.type === "iterator.source") {
      const files = Array.isArray(p.files) ? (p.files as unknown[]).map(String) : [];
      if (!files.length) return { error: "迭代源还没选择文件" };
      const list = files.map((f) => `-i "${f}"`).join(" ");
      return { fragment: list.length > 200 ? list.slice(0, 200) + " …" : list, note: `迭代源：展开为 ${files.length} 个文件，每个各一条 -i` };
    }
    if (node.type === "iterator.match") {
      const files = Array.isArray(p.files) ? (p.files as unknown[]).map(String) : [];
      if (!files.length) return { error: "匹配源还没选择文件" };
      const stems = new Set(files.map((f) => f.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? f));
      return { fragment: `# 匹配源：${stems.size} 组文件`, note: `按文件名配对图片+音频，运行时展开为 ${stems.size} 个独立任务` };
    }
    const path = String(p.path ?? "").trim();
    if (!path) return { error: "还没选文件" };
    if (node.type === "source.image") return { fragment: `-loop 1 -i "${path}"`, note: "图片源：循环成连续帧" };
    if (node.type === "source.audio") return { fragment: `-i "${path}"` };
    return { fragment: `-i "${path}"` };
  }

  if (cat === "output") {
    const r = compileConnected(graph, nodeId);
    if ("error" in r) return { error: r.error };
    if ("note" in r) return { note: r.note };
    const comp = connectedComponents(graph).find((c) => c.nodes.some((n) => n.id === nodeId))!;
    const sinkIds = topo(comp, new Map(comp.nodes.map((n) => [n.id, n])))
      .filter((n) => categoryOf(n.type) === "output")
      .map((n) => n.id);
    const idx = Math.max(0, sinkIds.indexOf(nodeId));
    const o = r.job.outputs[idx];
    if (!o) return { error: "无法定位输出段" };
    const parts = o.maps.flatMap((m) => ["-map", m]).concat(o.args, [o.path]);
    const text = parts.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ");
    return {
      fragment: text,
      note: r.count > 1 ? `迭代源共 ${r.count} 个文件，以下是第 1 个的输出段` : "输出节点：本节点负责 -map 与输出文件路径",
    };
  }

  // 处理节点：展示它贡献的滤镜 / 参数片段
  return filterFragment(node, def);
}
