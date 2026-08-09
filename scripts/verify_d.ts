// 验证 .yjgraph 序列化往返：toGraph -> JSON -> fromGraph -> toGraph 边/handle 一致
import { toGraph, fromGraph } from "../src/lib/graphBridge.ts";

const nodes = [
  { id: "n1", type: "op", position: { x: 10, y: 20 }, data: { nodeType: "source.file", params: { path: "a.mp4" } } },
  { id: "n2", type: "op", position: { x: 200, y: 20 }, data: { nodeType: "filter.scale", params: { width: 1280, height: 720 } } },
  { id: "n3", type: "op", position: { x: 400, y: 20 }, data: { nodeType: "sink.file", params: { path: "o.mp4", mode: "auto", vcodec: "libx264", acodec: "aac" } } },
];
const edges = [
  { id: "e1", source: "n1", sourceHandle: "video__video", target: "n2", targetHandle: "in__video" },
  { id: "e2", source: "n2", sourceHandle: "out__video", target: "n3", targetHandle: "video__video" },
  { id: "e3", source: "n1", sourceHandle: "audio__audio", target: "n3", targetHandle: "audio__audio" },
];

const g1 = toGraph(nodes as any, edges as any);
const json = JSON.stringify({ version: 1, graph: g1 });
const parsed = JSON.parse(json);
const { nodes: n2, edges: e2 } = fromGraph(parsed.graph);
const g2 = toGraph(n2, e2);

// 比较边的 handle
const key = (e: any) => `${e.source}|${e.sourceHandle}|${e.target}|${e.targetHandle}`;
const s1 = new Set(g1.edges.map(key));
const s2 = new Set(g2.edges.map(key));
let ok = s1.size === s2.size;
for (const k of s1) if (!s2.has(k)) ok = false;
console.log("边数量 g1/g2:", g1.edges.length, g2.edges.length);
console.log("handle 完全一致:", ok);
console.log("节点位置保留:", n2[0].position.x === 10 && n2[1].position.x === 200);
console.log("参数保留:", (n2[2].data as any).params.path === "o.mp4");
if (!ok) {
  console.log("g1:", [...s1]);
  console.log("g2:", [...s2]);
  process.exit(1);
}
console.log("✅ .yjgraph 往返 OK");
