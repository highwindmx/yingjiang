// 端到端验证：硬编码一个「文件输入 → 缩放 1280x720 → 文件输出(H264)」图，
// 编译并打印 ffmpeg 命令，再用沙箱里的 ffmpeg 真实跑一遍，确认产出文件。
import { compileGraph, jobToArgs } from "../src/lib/compile.ts";
import type { Graph } from "../src/lib/graph.ts";
import { spawnSync } from "node:child_process";
import { existsSync, statSync, unlinkSync } from "node:fs";

const FFMPEG = "D:/Share/Scripts/Explore/ffmpegUI/src-tauri/binaries/ffmpeg_bin/ffmpeg.exe";

// 1) 造一个 2 秒测试源（无音频，用来验证 optional 音频 map 不报错）
const testSrc = "scripts/_testsrc.mp4";
if (!existsSync(testSrc)) {
  console.log("▸ 生成测试源:", testSrc);
  spawnSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "testsrc=size=1920x1080:rate=30", "-t", "2", testSrc], {
    stdio: "inherit",
  });
}

// 2) 构建样例图
const graph: Graph = {
  nodes: [
    { id: "src1", type: "source.file", params: { path: testSrc } },
    { id: "sc1", type: "filter.scale", params: { width: 1280, height: 720 } },
    {
      id: "out1",
      type: "sink.file",
      params: { path: "scripts/_out.mp4", vcodec: "libx264", crf: 23, preset: "medium", acodec: "aac" },
    },
  ],
  edges: [
    { id: "e1", from: "src1", fromPort: "video", to: "sc1", toPort: "in" },
    { id: "e2", from: "sc1", fromPort: "out", to: "out1", toPort: "video" },
    { id: "e3", from: "src1", fromPort: "audio", to: "out1", toPort: "audio" },
  ],
};

// 3) 编译
const job = compileGraph(graph);
console.log("\n=== 编译结果 ===");
console.log("inputs      :", job.inputs);
console.log("filterComplex:", job.filterComplex);
for (const o of job.outputs) {
  console.log(`output[${o.path}]`);
  console.log("  maps:", o.maps);
  console.log("  args:", o.args);
}

const argv = jobToArgs(job);
const cmdline = [FFMPEG, "-y", ...argv].map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ");
console.log("\n=== ffmpeg 命令 ===\n" + cmdline + "\n");

// 4) 真实运行
if (existsSync("scripts/_out.mp4")) unlinkSync("scripts/_out.mp4");
const r = spawnSync(FFMPEG, ["-y", ...argv], { stdio: "inherit" });
console.log("\nexit code:", r.status);
if (existsSync("scripts/_out.mp4")) {
  const st = statSync("scripts/_out.mp4");
  console.log(`✅ 输出文件已生成，大小 ${st.size} bytes`);
} else {
  console.log("❌ 未生成输出文件");
  process.exit(1);
}
