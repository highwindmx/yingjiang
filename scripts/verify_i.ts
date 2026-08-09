// 验证本轮新增节点：编译 + 真实 ffmpeg 跑一遍，确认 filter chain 合法、能出文件。
// 运行：node --experimental-strip-types scripts/verify_i.ts
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { compileGraph, jobToArgs } from "../src/lib/compile.ts";
import type { Graph, GraphNode, Edge } from "../src/lib/graph.ts";

const FFMPEG = "D:/Share/Scripts/Explore/ffmpegUI/src-tauri/binaries/ffmpeg_bin/ffmpeg.exe";
const SRC = "D:/Share/Scripts/Explore/yingJiang/scripts/_testsrc.mp4";
const SRCAV = "D:/Share/Scripts/Explore/yingJiang/scripts/_testav.mp4";
const SRT = "D:/Share/Scripts/Explore/yingJiang/scripts/_test.srt";
const OUT = "D:/Share/Scripts/Explore/yingJiang/scripts/_verify_i";

import { mkdirSync } from "node:fs";
mkdirSync(OUT, { recursive: true });

const n = (id: string, type: string, params: Record<string, unknown> = {}): GraphNode => ({ id, type, params });
const e = (from: string, to: string, fromPort = "out", toPort = "in"): Edge => ({
  id: `${from}->${to}:${fromPort}`,
  from,
  fromPort,
  to,
  toPort,
});

type Case = { name: string; graph: Graph; src: string; outfile: string };
const cases: Case[] = [
  {
    name: "pad 画布填充",
    src: SRC,
    outfile: `${OUT}/pad.mp4`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("f", "filter.pad", { w: 640, h: 480, x: 0, y: 0 }), n("o", "sink.file", { naming: "manual", path: `${OUT}/pad.mp4` })],
      edges: [e("s", "f"), e("f", "o")],
    },
  },
  {
    name: "fade 淡入淡出",
    src: SRC,
    outfile: `${OUT}/fade.mp4`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("f", "filter.fade", { fadeIn: 1, fadeOut: 1 }), n("o", "sink.file", { naming: "manual", path: `${OUT}/fade.mp4` })],
      edges: [e("s", "f"), e("f", "o")],
    },
  },
  {
    name: "eq 调色",
    src: SRC,
    outfile: `${OUT}/eq.mp4`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("f", "filter.eq", { brightness: 0.1, saturation: 1.2 }), n("o", "sink.file", { naming: "manual", path: `${OUT}/eq.mp4` })],
      edges: [e("s", "f"), e("f", "o")],
    },
  },
  {
    name: "deinterlace 去隔行+降噪",
    src: SRC,
    outfile: `${OUT}/di.mp4`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("f", "filter.deinterlace", { deint: "yadif", denoise: "hqdn3d" }), n("o", "sink.file", { naming: "manual", path: `${OUT}/di.mp4` })],
      edges: [e("s", "f"), e("f", "o")],
    },
  },
  {
    name: "reverse 倒放",
    src: SRC,
    outfile: `${OUT}/rev.mp4`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("f", "filter.reverse"), n("o", "sink.file", { naming: "manual", path: `${OUT}/rev.mp4` })],
      edges: [e("s", "f"), e("f", "o")],
    },
  },
  {
    name: "subtitle 字幕烧录",
    src: SRC,
    outfile: `${OUT}/sub.mp4`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("f", "filter.subtitle", { file: SRT, fontsize: 28 }), n("o", "sink.file", { naming: "manual", path: `${OUT}/sub.mp4` })],
      edges: [e("s", "f"), e("f", "o")],
    },
  },
  {
    name: "volume loudnorm",
    src: SRCAV,
    outfile: `${OUT}/norm.mp4`,
    graph: {
      nodes: [n("s", "source.file", { path: SRCAV, hasAudio: true }), n("f", "filter.volume", { mode: "loudnorm" }), n("o", "sink.file", { naming: "manual", path: `${OUT}/norm.mp4` })],
      edges: [e("s", "f"), e("f", "o")],
    },
  },
  {
    name: "split 音视频分离(双输出)",
    src: SRCAV,
    outfile: `${OUT}/split_v.mp4`,
    graph: {
      nodes: [
        n("s", "source.file", { path: SRCAV, hasAudio: true }),
        n("sp", "filter.split"),
        n("ov", "sink.file", { naming: "manual", path: `${OUT}/split_v.mp4` }),
        n("oa", "sink.file", { naming: "manual", path: `${OUT}/split_a.m4a`, vcodec: "none", acodec: "copy" }),
      ],
      edges: [e("s", "sp"), e("sp", "ov", "v"), e("sp", "oa", "a")],
    },
  },
  {
    name: "gif 导出",
    src: SRC,
    outfile: `${OUT}/out.gif`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("o", "sink.file", { naming: "manual", path: `${OUT}/out.gif`, gifFps: 12, gifWidth: 320 })],
      edges: [e("s", "o")],
    },
  },
  {
    name: "frameSeq 逐帧序列",
    src: SRC,
    outfile: `${OUT}/frame_001.png`,
    graph: {
      nodes: [n("s", "source.file", { path: SRC }), n("o", "sink.file", { naming: "manual", path: `${OUT}/frame.png`, ext: "png", frameSeq: true })],
      edges: [e("s", "o")],
    },
  },
];

let pass = 0;
let fail = 0;
for (const c of cases) {
  let runArgv: string[] = [];
  try {
    const job = compileGraph(c.graph);
    runArgv = ["-y", ...job.preArgs ?? [], ...job.inputs.flatMap((i) => ["-i", i]), ...(job.filterComplex ? ["-filter_complex", job.filterComplex] : [])];
    for (const o of job.outputs) {
      for (const m of o.maps) runArgv.push("-map", m);
      runArgv.push(...o.args, o.path);
    }
    execFileSync(FFMPEG, runArgv, { timeout: 60000, stdio: "pipe" });
    const exists = existsSync(c.outfile) || existsSync(c.outfile.replace(/0001/, "0002"));
    if (!exists) throw new Error(`输出文件不存在: ${c.outfile}`);
    console.log(`✅ ${c.name}`);
    pass++;
  } catch (err) {
    console.log(`❌ ${c.name} — ${(err as Error).message}`);
    console.log(`   argv: ${runArgv.join(" ")}`);
    fail++;
  }
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
