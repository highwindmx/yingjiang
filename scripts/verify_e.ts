import { compileGraph } from "../src/lib/compile.ts";
import { makeNode, toGraph } from "../src/lib/graphBridge.ts";
import type { Edge as RFEdge } from "@xyflow/react";

function build(naming: Record<string, unknown>) {
  const src = makeNode("source.file", { x: 0, y: 0 });
  src.data.params.path = "C:/videos/in.mp4";
  const sc = makeNode("filter.scale", { x: 0, y: 0 });
  const snk = makeNode("sink.file", { x: 0, y: 0 });
  snk.data.params = { ...snk.data.params, ...naming };
  const edges: RFEdge[] = [
    { id: "e1", source: src.id, sourceHandle: "video__video", target: sc.id, targetHandle: "in__video" },
    { id: "e2", source: sc.id, sourceHandle: "out__video", target: snk.id, targetHandle: "video__video" },
  ];
  return compileGraph(toGraph([src, sc, snk], edges)).outputs[0].path;
}

const cases: [string, Record<string, unknown>, string][] = [
  ["manual", { naming: "manual", path: "D:/out/custom.mp4" }, "D:/out/custom.mp4"],
  ["source", { naming: "source", suffix: "-out", ext: "mkv" }, "C:/videos/in-out.mkv"],
  ["rule", { naming: "rule", suffix: "-out", ext: "mp4", seq: 2, rule: "{source}{suffix}{seq}" }, "C:/videos/in-out2.mp4"],
  ["rule-date", { naming: "rule", suffix: "", ext: "mp4", rule: "{source}_{date}" }, /^C:\/videos\/in_\d{8}\.mp4$/],
];

let ok = true;
for (const [name, params, expect] of cases) {
  const got = build(params);
  const pass = typeof expect === "string" ? got === expect : expect.test(got);
  console.log(`${pass ? "✅" : "❌"} ${name}: ${got}`);
  if (!pass) { ok = false; console.log(`   expected: ${expect}`); }
}
console.log(ok ? "ALL PASS" : "FAILED");
process.exit(ok ? 0 : 1);
