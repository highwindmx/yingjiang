// 编译器验证：串联串行 / 硬件加速。（输出形态推断见 verify_h.ts）
// 运行：node --experimental-strip-types scripts/verify_g.ts
import { compileGraph, jobToArgs } from "../src/lib/compile.ts";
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

// 串联：source1 → scale1 → sink1(写out1, 串联) → source2(虚拟) → scale2 → sink2(写out2)
const chain: Graph = {
  nodes: [
    { id: "s1", type: "source.file", params: { path: "C:/a.mp4" } },
    { id: "sc1", type: "filter.scale", params: { width: 1280, height: 720 } },
    { id: "k1", type: "sink.file", params: { naming: "manual", path: "C:/out1.mp4", vcodec: "libx264", crf: 23, preset: "medium", acodec: "aac" } },
    { id: "s2", type: "source.file", params: { path: "" } },
    { id: "sc2", type: "filter.scale", params: { width: 640, height: 360 } },
    { id: "k2", type: "sink.file", params: { naming: "manual", path: "C:/out2.mp4", vcodec: "libx264", crf: 23, preset: "medium", acodec: "aac" } },
  ],
  edges: [
    { id: "e1", from: "s1", fromPort: "video", to: "sc1", toPort: "in" },
    { id: "e2", from: "sc1", fromPort: "out", to: "k1", toPort: "video" },
    { id: "e3", from: "s1", fromPort: "audio", to: "k1", toPort: "audio" },
    { id: "e4", from: "k1", fromPort: "out", to: "s2", toPort: "in" },
    { id: "e5", from: "s2", fromPort: "video", to: "sc2", toPort: "in" },
    { id: "e6", from: "sc2", fromPort: "out", to: "k2", toPort: "video" },
    { id: "e7", from: "s2", fromPort: "audio", to: "k2", toPort: "audio" },
  ],
};

console.log("【串联串行】");
try {
  const job = compileGraph(chain);
  const args = jobToArgs(job);
  check("单命令（1 个输入）", job.inputs.length === 1, `inputs=${JSON.stringify(job.inputs)}`);
  check("产生 2 个输出文件", job.outputs.length === 2, `outputs=${job.outputs.length}`);
  check("filterComplex 含两段 scale", (job.filterComplex ?? "").includes("scale=1280:720") && (job.filterComplex ?? "").includes("scale=640:360"));
  check("输出 out1 与 out2 都在", job.outputs.some((o) => o.path === "C:/out2.mp4") && job.outputs.some((o) => o.path === "C:/out1.mp4"));
} catch (e) {
  check("串联编译不抛错", false, (e as Error).message);
}

// 输出类型=audio
console.log("【输出类型=仅音频】");
const aud: Graph = {
  nodes: [
    { id: "a1", type: "source.audio", params: { path: "C:/m.mp3" } },
    { id: "k", type: "sink.file", params: { naming: "manual", path: "C:/o.aac", vcodec: "libx264", acodec: "aac" } },
  ],
  edges: [{ id: "e", from: "a1", fromPort: "audio", to: "k", toPort: "audio" }],
};
try {
  const job = compileGraph(aud);
  check("音频输出仅含音频流", job.outputs[0].maps.length === 1 && job.outputs[0].maps[0].includes(":a"));
  check("音频输出带 -c:a", job.outputs[0].args.includes("-c:a"));
} catch (e) {
  check("音频编译不抛错", false, (e as Error).message);
}

// 硬件加速 -hwaccel
console.log("【硬件加速解码】");
const hw: Graph = {
  nodes: [
    { id: "s", type: "source.file", params: { path: "C:/a.mp4" } },
    { id: "k", type: "sink.file", params: { naming: "manual", path: "C:/o.mp4", vcodec: "libx264", acodec: "aac", hwaccel: "cuda" } },
  ],
  edges: [{ id: "e", from: "s", fromPort: "video", to: "k", toPort: "video" }],
};
try {
  const job = compileGraph(hw);
  check("preArgs 含 -hwaccel cuda", !!job.preArgs && job.preArgs.includes("-hwaccel") && job.preArgs.includes("cuda"), JSON.stringify(job.preArgs));
} catch (e) {
  check("hwaccel 编译不抛错", false, (e as Error).message);
}

// 硬件编码器
console.log("【硬件编码器】");
const he: Graph = {
  nodes: [
    { id: "s", type: "source.file", params: { path: "C:/a.mp4" } },
    { id: "k", type: "sink.file", params: { naming: "manual", path: "C:/o.mp4", vcodec: "libx264", acodec: "aac", hwenc: "h264_nvenc" } },
  ],
  edges: [{ id: "e", from: "s", fromPort: "video", to: "k", toPort: "video" }],
};
try {
  const job = compileGraph(he);
  check("args 含 -c:v h264_nvenc", job.outputs[0].args.includes("-c:v") && job.outputs[0].args.includes("h264_nvenc"));
  check("硬件编码器带 -pix_fmt yuv420p", job.outputs[0].args.includes("-pix_fmt") && job.outputs[0].args.includes("yuv420p"));
} catch (e) {
  check("hwenc 编译不抛错", false, (e as Error).message);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
