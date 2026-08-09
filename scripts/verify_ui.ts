import { makeNode, toGraph } from "../src/lib/graphBridge.ts";
import { compileGraph, jobToArgs } from "../src/lib/compile.ts";

const src = makeNode("source.file", { x: 0, y: 0 });
const sc = makeNode("filter.scale", { x: 0, y: 0 });
const snk = makeNode("sink.file", { x: 0, y: 0 });
src.data.params.path = "in.mp4";
sc.data.params.width = 1920;
sc.data.params.height = 1080;
snk.data.params.path = "out.mp4";
snk.data.params.vcodec = "libx265";
snk.data.params.acodec = "none";

const nodes = [src, sc, snk] as any[];
const edges = [
  { id: "e1", source: src.id, sourceHandle: "video__video", target: sc.id, targetHandle: "in__video" },
  { id: "e2", source: sc.id, sourceHandle: "out__video", target: snk.id, targetHandle: "video__video" },
  { id: "e3", source: src.id, sourceHandle: "audio__audio", target: snk.id, targetHandle: "audio__audio" },
] as any[];

const job = compileGraph(toGraph(nodes, edges));
console.log("UI -> 引擎编译结果:");
console.log("ffmpeg -y " + jobToArgs(job).join(" "));
