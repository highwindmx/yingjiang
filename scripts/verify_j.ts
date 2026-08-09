import { compileGraph, jobToArgs, describeOutput, inferShapes } from "../src/lib/compile.ts";
import type { Graph, GraphNode } from "../src/lib/graph.ts";

const FFMPEG = "D:/Share/Scripts/Explore/ffmpegUI/src-tauri/binaries/ffmpeg_bin/ffmpeg.exe";
const SRC = "D:/Share/Scripts/Explore/yingJiang/scripts/_testav.mp4";
const SRCSILENT = "D:/Share/Scripts/Explore/yingJiang/scripts/_testsrc.mp4";
const SRT = "D:/Share/Scripts/Explore/yingJiang/scripts/_test.srt";
const OUT = "D:/Share/Scripts/Explore/yingJiang/scripts/_vj";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";

mkdirSync(OUT, { recursive: true });

const n = (id: string, type: string, params: Record<string, unknown> = {}): GraphNode => ({ id, type, params });
const e = (from: string, to: string, fromPort = "out", toPort = "in") => ({ id: `${from}->${to}:${fromPort}`, from, fromPort, to, toPort });

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) {
    pass++;
    console.log(`✅ ${name} ${extra}`);
  } else {
    fail++;
    console.log(`❌ ${name} ${extra}`);
  }
}

// 1) describeOutput: 未探测 → "音轨探测中…"
{
  const g: Graph = { nodes: [n("s", "source.file", { path: SRC }), n("o", "sink.file", { naming: "manual", path: `${OUT}/x.mp4` })], edges: [e("s", "o")] };
  const d = describeOutput(g.nodes[1], g);
  check("describeOutput 未探测显示探测中", d.label.includes("探测中"), `→ "${d.label}"`);
}
// 2) describeOutput: hasAudio=true → 视频+声音
{
  const g: Graph = { nodes: [n("s", "source.file", { path: SRC, hasAudio: true }), n("o", "sink.file", { naming: "manual", path: `${OUT}/x.mp4` })], edges: [e("s", "o")] };
  const d = describeOutput(g.nodes[1], g);
  check("describeOutput hasAudio=true 显示视频+声音", d.label.includes("视频 + 声音"), `→ "${d.label}"`);
}
// 3) describeOutput: hasAudio=false → 无声
{
  const g: Graph = { nodes: [n("s", "source.file", { path: SRCSILENT, hasAudio: false }), n("o", "sink.file", { naming: "manual", path: `${OUT}/x.mp4` })], edges: [e("s", "o")] };
  const d = describeOutput(g.nodes[1], g);
  check("describeOutput hasAudio=false 显示无声视频", d.label.includes("无声视频"), `→ "${d.label}"`);
}

// 4) 软字幕：argv 含额外 -i(字幕) 与 -map N:s 与 -c:s
{
  const g: Graph = {
    nodes: [n("s", "source.file", { path: SRC, hasAudio: true }), n("w", "filter.subtitle", { mode: "soft", file: SRT }), n("o", "sink.file", { naming: "manual", path: `${OUT}/soft.mp4` })],
    edges: [e("s", "w"), e("w", "o")],
  };
  const job = compileGraph(g);
  const argv = jobToArgs(job);
  const subIdx = job.inputs.length - 1; // 字幕是最后追加的输入
  const hasSubInput = job.inputs.includes(SRT);
  const hasMapS = argv.includes(`${subIdx}:s`);
  const hasCs = argv.includes("-c:s");
  // 运行真实 ffmpeg 验证能产出带字幕轨的文件
  execFileSync(FFMPEG, ["-y", ...argv], { stdio: "ignore" });
  let hasStream = false;
  try {
    const out = execFileSync("D:/Share/Scripts/Explore/ffmpegUI/src-tauri/binaries/ffmpeg_bin/ffprobe.exe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", `${OUT}/soft.mp4`]).toString();
    hasStream = out.includes('"codec_type": "subtitle"');
  } catch {}
  check("软字幕: 追加字幕输入", hasSubInput, `inputs=${job.inputs.length}`);
  check("软字幕: -map N:s 存在", hasMapS, `argv含 ${subIdx}:s`);
  check("软字幕: -c:s 存在", hasCs);
  check("软字幕: 实跑产出字幕轨", hasStream);
}

// 5) 自定义滤镜：gblur 出现在 filtergraph
{
  const g: Graph = {
    nodes: [n("s", "source.file", { path: SRC, hasAudio: true }), n("c", "filter.custom", { chain: "gblur=sigma=2", appliesTo: "video" }), n("o", "sink.file", { naming: "manual", path: `${OUT}/cus.mp4` })],
    edges: [e("s", "c"), e("c", "o")],
  };
  const job = compileGraph(g);
  const fc = job.filterComplex ?? "";
  check("自定义滤镜: filtergraph 含 gblur", fc.includes("gblur=sigma=2"), `→ ${fc}`);
  execFileSync(FFMPEG, ["-y", ...jobToArgs(job)], { stdio: "ignore" });
  const exist = (() => { try { execFileSync("cmd", ["/c", "if", "exist", `${OUT}/cus.mp4`, "exit", "0"]); return true; } catch { return false; } })();
  check("自定义滤镜: 实跑产出文件", exist);
}

// 6) 硬烧录仍走 subtitles 滤镜（不追加输入）
{
  const g: Graph = {
    nodes: [n("s", "source.file", { path: SRC, hasAudio: true }), n("w", "filter.subtitle", { mode: "burn", file: SRT, fontsize: 30 }), n("o", "sink.file", { naming: "manual", path: `${OUT}/burn.mp4` })],
    edges: [e("s", "w"), e("w", "o")],
  };
  const job = compileGraph(g);
  const fc = job.filterComplex ?? "";
  check("硬烧录: 用 subtitles= 滤镜", fc.includes("subtitles=") && !job.inputs.includes(SRT), `→ ${fc}`);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
