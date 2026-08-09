// 输出形态推断验证（取代原「输出类型」下拉）。
// 运行：node --experimental-strip-types scripts/verify_h.ts
import { compileGraph, jobToArgs, describeOutput } from "../src/lib/compile.ts";
import type { Graph } from "../src/lib/graph.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name} ${extra ? "→ " + extra : ""}`);
  }
}

const ENC = { vcodec: "libx264", crf: 23, preset: "medium", acodec: "aac" };

/** 视频源 → 输出 */
function videoGraph(sinkParams: Record<string, unknown>, withAudioEdge = false): Graph {
  return {
    nodes: [
      { id: "s", type: "source.file", params: { path: "C:/a.mp4" } },
      { id: "k", type: "sink.file", params: { naming: "manual", ...ENC, ...sinkParams } },
    ],
    edges: [
      { id: "e1", from: "s", fromPort: "video", to: "k", toPort: "video" },
      ...(withAudioEdge
        ? [{ id: "e2", from: "s", fromPort: "audio", to: "k", toPort: "audio" }]
        : []),
    ],
  };
}

/** 图片源（+可选音频源） → 输出 */
function imageGraph(sinkParams: Record<string, unknown>, withAudio = false): Graph {
  return {
    nodes: [
      { id: "img", type: "source.image", params: { path: "C:/p.png" } },
      ...(withAudio ? [{ id: "au", type: "source.audio", params: { path: "C:/m.mp3" } }] : []),
      { id: "k", type: "sink.file", params: { naming: "manual", ...ENC, ...sinkParams } },
    ],
    edges: [
      { id: "e1", from: "img", fromPort: "image", to: "k", toPort: "image" },
      ...(withAudio ? [{ id: "e2", from: "au", fromPort: "audio", to: "k", toPort: "audio" }] : []),
    ],
  };
}

const sinkOf = (g: Graph) => g.nodes.find((n) => n.id === "k")!;

console.log("【视频输出：音轨默认跟随，不存在“仅视频”这种独立类型】");
{
  const g = videoGraph({ path: "C:/o.mp4" });
  const args = jobToArgs(compileGraph(g));
  const d = describeOutput(sinkOf(g), g);
  check("未连音频线也自动带源音轨", args.includes("0:a?") && !args.includes("-an"), args.join(" "));
  check("输入流 map 不带方括号（[0:v] 是非法写法）", args.includes("0:v") && !args.includes("[0:v]"), args.join(" "));
  check("描述为「视频 + 源音轨」", d.kind === "video" && d.label.includes("源音轨"), d.label);
}
{
  const g = videoGraph({ path: "C:/o.mp4" }, true);
  const d = describeOutput(sinkOf(g), g);
  check("显式连音频线 → 「视频 + 指定音轨」", d.kind === "video" && d.label.includes("指定音轨"), d.label);
}
{
  const g = videoGraph({ path: "C:/o.mp4", acodec: "none" }, true);
  const args = jobToArgs(compileGraph(g));
  const d = describeOutput(sinkOf(g), g);
  check("acodec=none → 静音视频，出现 -an", d.kind === "silent-video" && args.includes("-an"), args.join(" "));
  check("静音时不再 -map 音频（避免与 -an 冲突）", !args.includes("0:a?"), args.join(" "));
}

console.log("【图片输入：按输出扩展名决定出图还是出视频】");
{
  const g = imageGraph({ path: "C:/o.png" });
  const job = compileGraph(g);
  const args = jobToArgs(job);
  const d = describeOutput(sinkOf(g), g);
  check("输出 .png → 单帧图片", d.kind === "image", d.label);
  check(".png 带 -frames:v 1", args.includes("-frames:v") && args.includes("1"), args.join(" "));
  check(".png 不做 loop", !(job.filterComplex ?? "").includes("loop="), job.filterComplex ?? "(none)");
}
{
  const g = imageGraph({ path: "C:/o.mp4" });
  const job = compileGraph(g);
  const args = jobToArgs(job);
  const d = describeOutput(sinkOf(g), g);
  check("输出 .mp4 → 静止视频", d.kind === "still-video", d.label);
  check(".mp4 做 loop", (job.filterComplex ?? "").includes("loop="), job.filterComplex ?? "(none)");
  check("🔴 无音频时必须有 -t 收尾（否则无限编码）", args.includes("-t"), args.join(" "));
  check("默认时长 5 秒", args[args.indexOf("-t") + 1] === "5", args.join(" "));
}
{
  const g = imageGraph({ path: "C:/o.mp4", stillDur: 12 });
  const args = jobToArgs(compileGraph(g));
  check("自定义静止时长生效 -t 12", args[args.indexOf("-t") + 1] === "12", args.join(" "));
  check("描述含 12 秒", describeOutput(sinkOf(g), g).label.includes("12 秒"), describeOutput(sinkOf(g), g).label);
}
{
  const g = imageGraph({ path: "C:/o.mp4" }, true);
  const args = jobToArgs(compileGraph(g));
  const d = describeOutput(sinkOf(g), g);
  check("图+音 → -shortest 收尾，不用 -t", args.includes("-shortest") && !args.includes("-t"), args.join(" "));
  check("图+音描述为「与音频等长」", d.label.includes("与音频等长"), d.label);
}
{
  const g = imageGraph({ path: "C:/o.png" }, true);
  const d = describeOutput(sinkOf(g), g);
  check("图片格式 + 接了音频 → 给出忽略音频的告警", !!d.warn, d.warn ?? "(无告警)");
}

console.log("【纯音频输出】");
{
  const g: Graph = {
    nodes: [
      { id: "s", type: "source.file", params: { path: "C:/a.mp4" } },
      { id: "k", type: "sink.file", params: { naming: "manual", path: "C:/o.aac", ...ENC } },
    ],
    edges: [{ id: "e1", from: "s", fromPort: "audio", to: "k", toPort: "audio" }],
  };
  const job = compileGraph(g);
  const d = describeOutput(sinkOf(g), g);
  check("只连音频 → 纯音频", d.kind === "audio", d.label);
  check("纯音频不 map 视频", job.outputs[0].maps.every((m) => !m.includes(":v")), JSON.stringify(job.outputs[0].maps));
}

console.log("【命名方式为规则时按 ext 参数判定扩展名】");
{
  const g = imageGraph({ naming: "rule", ext: "png", rule: "{source}{suffix}", suffix: "-shot" });
  check("rule + ext=png → 单帧图片", describeOutput(sinkOf(g), g).kind === "image");
  const g2 = imageGraph({ naming: "rule", ext: "mp4", rule: "{source}{suffix}", suffix: "-still" });
  check("rule + ext=mp4 → 静止视频", describeOutput(sinkOf(g2), g2).kind === "still-video");
}

console.log("【未连接任何输入】");
{
  const g: Graph = {
    nodes: [
      { id: "s", type: "source.file", params: { path: "C:/a.mp4" } },
      { id: "k", type: "sink.file", params: { naming: "manual", path: "C:/o.mp4", ...ENC } },
    ],
    edges: [],
  };
  check("描述为「未连接任何输入」", describeOutput(sinkOf(g), g).kind === "none");
  let threw = "";
  try {
    compileGraph(g);
  } catch (e) {
    threw = (e as Error).message;
  }
  check("编译期报错且提示清晰", threw.includes("未连接任何输入"), threw || "(未抛错)");
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
