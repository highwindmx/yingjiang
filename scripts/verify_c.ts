// C 阶段端到端验证：用真实 ffmpeg 造素材并跑各新增节点场景，确认编译器产物可运行。
// 每步 ffmpeg 调用限时 60s，即时打印进度，避免某场景卡死时整体无输出。
import { compileGraph, jobToArgs } from "../src/lib/compile.ts";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const FFMPEG = "D:/Share/Scripts/Explore/yingJiang/src-tauri/binaries/ffmpeg_bin/ffmpeg.exe";
const WORK = "D:/Share/Scripts/Explore/yingJiang/scripts/_verify";
fs.mkdirSync(WORK, { recursive: true });

function run(args: string[]): { code: number | null; out: string } {
  const r = spawnSync(FFMPEG, ["-y", ...args], { cwd: WORK, encoding: "utf8", maxBuffer: 30 * 1024 * 1024, timeout: 60000 });
  if (r.error) return { code: null, out: "SPAWN ERROR: " + r.error.message };
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

function makeAsset(name: string, args: string[]) {
  console.error(`▶ 造素材 ${name} ...`);
  const r = run(args);
  if (r.code !== 0) throw new Error(`素材生成失败 ${name}: ${r.out.slice(-300)}`);
  console.error(`  ok`);
}

makeAsset("v1", ["-f", "lavfi", "-i", "color=c=blue:s=320x240:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "v1.mp4"]);
makeAsset("v2", ["-f", "lavfi", "-i", "color=c=green:s=320x240:d=2", "-f", "lavfi", "-i", "sine=frequency=660:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "v2.mp4"]);
makeAsset("a1", ["-f", "lavfi", "-i", "sine=frequency=880:duration=3", "a1.wav"]);
makeAsset("a2", ["-f", "lavfi", "-i", "sine=frequency=330:duration=3", "a2.wav"]);
makeAsset("img", ["-f", "lavfi", "-i", "color=c=red:s=200x150", "-frames:v", "1", "img.png"]);

function pickFont(): string {
  for (const f of ["C:/Windows/Fonts/msyh.ttf", "C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/calibri.ttf"]) {
    if (fs.existsSync(f)) return f;
  }
  return "C:/Windows/Fonts/msyh.ttf";
}
const FONT = pickFont();
console.error(`字体: ${FONT}`);

let nid = 0;
const node = (type: string, params: Record<string, unknown> = {}) => ({ id: `n${nid++}`, type, params });
const edge = (from: string, fromPort: string, to: string, toPort: string) => ({ id: `e${nid++}`, from, fromPort, to, toPort });
const graph = (nodes: any[], edges: any[]) => ({ nodes, edges });

let pass = 0;
let fail = 0;
function check(name: string, g: any, expect: string[]) {
  console.error(`▶ 场景 ${name} ...`);
  try {
    const job = compileGraph(g);
    const argv = jobToArgs(job);
    const r = run(argv);
    if (r.code !== 0) {
      fail++;
      console.log(`❌ ${name} (code ${r.code})\n   cmd: ffmpeg -y ${argv.join(" ")}\n   err: ${r.out.slice(-400)}`);
      return;
    }
    const missing = expect.filter((f) => {
      const p = path.join(WORK, f);
      return !fs.existsSync(p) || fs.statSync(p).size === 0;
    });
    if (missing.length) {
      fail++;
      console.log(`❌ ${name}: 输出缺失/为空 ${missing}`);
      return;
    }
    pass++;
    console.log(`✅ ${name}`);
  } catch (e: any) {
    fail++;
    console.log(`❌ ${name} 编译错误: ${e.message}`);
  }
}

// 1) 叠加/画中画：视频 + 图片（缩放 0.3）置于右下
{
  const s1 = node("source.file", { path: "v1.mp4" });
  const img = node("source.image", { path: "img.png" });
  const ov = node("filter.overlay", { pos: "br", margin: 20, scale: 0.3 });
  const snk = node("sink.file", { path: "v_ov.mp4", vcodec: "libx264", acodec: "copy" });
  check("overlay(图+视频)", graph(
    [s1, img, ov, snk],
    [edge(s1.id, "video", ov.id, "main"), edge(img.id, "image", ov.id, "overlay"), edge(ov.id, "out", snk.id, "video"), edge(s1.id, "audio", snk.id, "audio")]
  ), ["v_ov.mp4"]);
}

// 2) 视频拼接：v1 + v2 → concat
{
  const s1 = node("source.file", { path: "v1.mp4" });
  const s2 = node("source.file", { path: "v2.mp4" });
  const cc = node("filter.concat");
  const snk = node("sink.file", { path: "v_concat.mp4", vcodec: "libx264", acodec: "copy" });
  check("concat(视频拼接)", graph(
    [s1, s2, cc, snk],
    [edge(s1.id, "video", cc.id, "in"), edge(s2.id, "video", cc.id, "in"), edge(cc.id, "out", snk.id, "video"), edge(s1.id, "audio", snk.id, "audio")]
  ), ["v_concat.mp4"]);
}

// 3) 混音：a1 + a2 → amix → 音频输出
{
  const a1 = node("source.audio", { path: "a1.wav" });
  const a2 = node("source.audio", { path: "a2.wav" });
  const mx = node("filter.amix", { duration: "longest", normalize: true });
  const snk = node("sink.file", { mode: "audio", path: "a_mix.m4a", acodec: "copy" });
  check("amix(混音)", graph(
    [a1, a2, mx, snk],
    [edge(a1.id, "audio", mx.id, "in"), edge(a2.id, "audio", mx.id, "in"), edge(mx.id, "out", snk.id, "audio")]
  ), ["a_mix.m4a"]);
}

// 4) 文字水印
{
  const s1 = node("source.file", { path: "v1.mp4" });
  const tw = node("filter.text_watermark", { text: "影匠 Test", fontsize: 28, fontfile: FONT, pos: "br", margin: 16 });
  const snk = node("sink.file", { path: "v_txt.mp4", vcodec: "libx264", acodec: "copy" });
  check("text_watermark(文字水印)", graph(
    [s1, tw, snk],
    [edge(s1.id, "video", tw.id, "in"), edge(tw.id, "out", snk.id, "video"), edge(s1.id, "audio", snk.id, "audio")]
  ), ["v_txt.mp4"]);
}

// 5) 变速 2x（视频+音频同步）
{
  const s1 = node("source.file", { path: "v1.mp4" });
  const sp = node("filter.speed", { factor: 2 });
  const snk = node("sink.file", { path: "v_speed.mp4", vcodec: "libx264", acodec: "aac" });
  check("speed(变速2x)", graph(
    [s1, sp, snk],
    [edge(s1.id, "video", sp.id, "in"), edge(s1.id, "audio", sp.id, "audio"), edge(sp.id, "out", snk.id, "video"), edge(sp.id, "audio", snk.id, "audio")]
  ), ["v_speed.mp4"]);
}

// 6) 图 + 音 → 视频
{
  const img = node("source.image", { path: "img.png" });
  const a1 = node("source.audio", { path: "a1.wav" });
  const snk = node("sink.file", { path: "v_img.mp4", vcodec: "libx264", acodec: "aac" });
  check("image+audio(图+音生成视频)", graph(
    [img, a1, snk],
    [edge(img.id, "image", snk.id, "image"), edge(a1.id, "audio", snk.id, "audio")]
  ), ["v_img.mp4"]);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
