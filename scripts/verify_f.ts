// 队列框架逻辑冒烟测试：模拟「加入队列」后每个文件项的图克隆 + 源替换 + 序号注入。
// 不依赖 ffmpeg，只验证编译与输出路径唯一性。
import { compileGraph } from "../src/lib/compile.ts";
import type { Graph } from "../src/lib/graph.ts";

function injectIndex(p: string, i: number): string {
  const dot = p.lastIndexOf(".");
  const idx = String(i).padStart(3, "0");
  if (dot <= 0) return `${p}_${idx}`;
  return `${p.slice(0, dot)}_${idx}${p.slice(dot)}`;
}

// 构造一张图：文件输入 -> 缩放 -> 编码与输出(manual: output.mp4)
const graph: Graph = {
  nodes: [
    { id: "s1", type: "source.file", params: { path: "" } },
    { id: "s2", type: "filter.scale", params: { width: 1280, height: 720 } },
    { id: "s3", type: "sink.file", params: { path: "output.mp4", naming: "manual" } },
  ],
  edges: [
    { id: "e1", from: "s1", fromPort: "video", to: "s2", toPort: "in" },
    { id: "e2", from: "s2", fromPort: "out", to: "s3", toPort: "video" },
  ],
};

const files = ["D:/v/clipA.mp4", "D:/v/clipB.mp4", "D:/v/clipC.mp4"];
const total = files.length;
const outPaths: string[] = [];

for (let i = 0; i < total; i++) {
  const g: Graph = JSON.parse(JSON.stringify(graph));
  const sid = g.nodes.find((n) => n.type === "source.file")!.id;
  g.nodes.find((n) => n.id === sid)!.params.path = files[i];
  const job = compileGraph(g);
  if (total > 1) for (const o of job.outputs) o.path = injectIndex(o.path, i + 1);
  outPaths.push(job.outputs[0].path);
  console.log(`项 ${i + 1}/${total}: 源=${files[i].split("/").pop()} -> 输出=${job.outputs[0].path} (-i 数=${job.inputs.length})`);
}

const uniq = new Set(outPaths);
const ok = uniq.size === outPaths.length && outPaths.every((p) => /_\d{3}\.mp4$/.test(p));
console.log(ok ? "\n✅ 队列序号注入正确，输出路径互不覆盖" : "\n❌ 输出路径可能重复或格式不对");
process.exit(ok ? 0 : 1);
