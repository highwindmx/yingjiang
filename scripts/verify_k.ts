// 端到端验证「自定义节点」三种模板（filter / source / output）能否正确编译。
// 运行：node --experimental-strip-types scripts/verify_k.ts
import { compileGraph, jobToArgs, describeOutput, inferShapes } from "../src/lib/compile.ts";
import { normalizeCustomDef, toNodeDef, applyCustomNodes, type CustomNodeDef } from "../src/lib/customNodes.ts";
import { NODE_DEFS } from "../src/lib/nodes.ts";
import { newId, type Graph, type GraphNode } from "../src/lib/graph.ts";

const SRC = "D:/Share/Scripts/Explore/yingJiang/scripts/_testav.mp4";

let pass = 0,
  fail = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) {
    pass++;
    console.log(`✅ ${name} ${extra}`);
  } else {
    fail++;
    console.log(`❌ ${name} ${extra}`);
  }
}

const n = (id: string, type: string, params: Record<string, unknown> = {}): GraphNode => ({ id, type, params });
const e = (from: string, to: string, fromPort = "out", toPort = "in") => ({
  id: `${from}->${to}:${fromPort}`,
  from,
  fromPort,
  to,
  toPort,
});

// 注册一个 filter 模板自定义节点
const blur: CustomNodeDef = normalizeCustomDef({
  id: "custom.blur",
  title: "我的模糊",
  category: "process",
  inputs: [{ id: "in", type: "media" }],
  outputs: [{ id: "out", type: "media" }],
  params: [
    { key: "sigma", label: "强度", type: "number", default: 3 },
    { key: "mode", label: "模式", type: "select", default: "v", options: [{ value: "v", label: "画面" }, { value: "a", label: "声音" }] },
  ],
  compile: { template: "filter", filter: "gblur=sigma={sigma}", appliesTo: "video" },
});
applyCustomNodes([blur]);
check("filter 节点注入注册表", !!NODE_DEFS["custom.blur"]);
const blurDef = NODE_DEFS["custom.blur"];
check("filter 节点参数含 sigma", blurDef.params.some((p) => p.key === "sigma"));

// 1) filter 自定义节点编译
{
  const g: Graph = {
    nodes: [
      n("s", "source.file", { path: SRC }),
      n("b", "custom.blur", { sigma: 4 }),
      n("o", "sink.file", { naming: "manual", path: "scripts/_vj/out_filter.mp4" }),
    ],
    edges: [e("s", "b"), e("b", "o")],
  };
  try {
    const job = compileGraph(g);
    const text = jobToArgs(job).join(" ");
    check("filter 编译出 gblur=sigma=4", text.includes("gblur=sigma=4"), `\n   ${text}`);
  } catch (err) {
    check("filter 编译不抛错", false, String(err));
  }
}

// 2) source 模板自定义节点（自带 path 参数）
const mySrc: CustomNodeDef = normalizeCustomDef({
  id: "custom.mysrc",
  title: "我的源",
  category: "source",
  compile: { template: "source" },
});
applyCustomNodes([mySrc]);
{
  const def = NODE_DEFS["custom.mysrc"];
  check("source 节点无输入口", def.inputs.length === 0);
  check("source 节点带 path 参数(归一化补齐)", def.params.some((p) => p.key === "path"));
  const g: Graph = {
    nodes: [
      n("ms", "custom.mysrc", { path: SRC }),
      n("o", "sink.file", { naming: "manual", path: "scripts/_vj/out_src.mp4" }),
    ],
    edges: [e("ms", "o")],
  };
  try {
    const job = compileGraph(g);
    check("source 编译以 -i <文件> 开头", job.inputs.includes(SRC));
  } catch (err) {
    check("source 编译不抛错", false, String(err));
  }
}

// 3) output 模板自定义节点（自带 path + ext）
const myOut: CustomNodeDef = normalizeCustomDef({
  id: "custom.myout",
  title: "我的输出",
  category: "output",
  compile: { template: "output" },
});
applyCustomNodes([myOut]);
{
  const def = NODE_DEFS["custom.myout"];
  check("output 节点输入口可多接", def.inputs[0]?.multi === true);
  check("output 节点带 path/ext 参数", def.params.some((p) => p.key === "path") && def.params.some((p) => p.key === "ext"));
  const g: Graph = {
    nodes: [
      n("s", "source.file", { path: SRC }),
      n("mo", "custom.myout", { path: "scripts/_vj/out_custom.mp4", ext: "mp4" }),
    ],
    edges: [e("s", "mo")],
  };
  try {
    const job = compileGraph(g);
    check("output 编译产出目标文件", job.outputs.some((o) => o.path.endsWith("out_custom.mp4")));
    const desc = describeOutput(g.nodes[1], g, inferShapes(g));
    check("output describeOutput 给出视频标签", desc.kind === "video" || desc.kind === "silent-video", `kind=${desc.kind}`);
  } catch (err) {
    check("output 编译不抛错", false, String(err));
  }
}

// 4) custom output 写音频扩展名 → 自动只出声音
// （模拟 App 里媒体探测后写入的 hasAudio，否则 source.file/custom 源默认不引用音轨）
{
  const g: Graph = {
    nodes: [
      n("s", "source.file", { path: SRC, hasAudio: true }),
      n("mo", "custom.myout", { path: "scripts/_vj/out_custom.mp3", ext: "mp3" }),
    ],
    edges: [e("s", "mo")],
  };
  try {
    const job = compileGraph(g);
    const text = jobToArgs(job).join(" ");
    check("音频扩展名 → 丢画面(-vn)", text.includes("-vn"), `\n   ${text}`);
  } catch (err) {
    check("音频输出编译不抛错", false, String(err));
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
