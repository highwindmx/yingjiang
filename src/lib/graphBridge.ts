// React Flow 节点/边 ↔ 引擎 Graph 的互转桥接。
// handle id 编码为 `${portName}__${portType}`，既供 React Flow 唯一标识，也便于连线校验。
import type { Node, Edge as RFEdge } from "@xyflow/react";
import type { Graph, GraphNode, Edge } from "./graph.ts";
import { getNodeDef, migrateNodeType, migratePort, NODE_DEFS } from "./nodes.ts";

export interface OpNodeData extends Record<string, unknown> {
  nodeType: string;
  params: Record<string, unknown>;
}

export function portHandleId(name: string, type: string): string {
  return `${name}__${type}`;
}

/** 从编码后的 handle id 解析出端口名（去掉 `__type` 后缀） */
export function parsePortName(handleId?: string | null): string {
  if (!handleId) return "";
  const i = handleId.lastIndexOf("__");
  return i >= 0 ? handleId.slice(0, i) : handleId;
}

/** 构造一个带默认参数的初始节点 */
export function makeNode(type: string, position: { x: number; y: number }): Node {
  const def = getNodeDef(type);
  const params: Record<string, unknown> = {};
  for (const p of def.params) params[p.key] = p.default;
  return {
    id: `n_${Math.random().toString(36).slice(2, 9)}`,
    type: "op",
    position,
    data: { nodeType: type, params } as OpNodeData,
  };
}

/** React Flow 状态 → 引擎 Graph（编译器消费） */
export function toGraph(nodes: Node[], edges: RFEdge[]): Graph {
  const gnodes: GraphNode[] = nodes.map((n) => {
    const d = n.data as OpNodeData;
    return { id: n.id, type: d.nodeType, params: d.params, x: n.position.x, y: n.position.y };
  });
  const gedges: Edge[] = edges.map((e) => ({
    id: e.id,
    from: e.source,
    fromPort: parsePortName(e.sourceHandle),
    to: e.target,
    toPort: parsePortName(e.targetHandle),
  }));
  return { nodes: gnodes, edges: gedges };
}

/**
 * 引擎 Graph → React Flow 状态。
 * 同时负责**老图迁移**：旧版本端口分 video/audio/image/file，节点类型有 filter.delogo，
 * 这里统一折叠到新的 media 端口与新类型名，老的 .yjgraph 依然打得开。
 */
export function fromGraph(graph: Graph): { nodes: Node[]; edges: RFEdge[] } {
  const typeOf = new Map<string, string>();
  const nodes: Node[] = graph.nodes
    .filter((gn) => !!NODE_DEFS[migrateNodeType(gn.type)])
    .map((gn) => {
      const t = migrateNodeType(gn.type);
      typeOf.set(gn.id, t);
      const def = getNodeDef(t);
      const params: Record<string, unknown> = {};
      // 先填默认值，再用文件中存的全部参数覆盖（含运行时动态字段 hasAudio/_probedPath 等），
      // 否则载入预设/图后音轨探测结果被丢掉，会误报"无声视频"
      for (const p of def.params) params[p.key] = p.default;
      for (const k of Object.keys(gn.params ?? {})) params[k] = (gn.params as Record<string, unknown>)[k];
      return {
        id: gn.id,
        type: "op",
        position: { x: gn.x ?? 0, y: gn.y ?? 0 },
        data: { nodeType: t, params } as OpNodeData,
      };
    });

  const handleOf = (nodeId: string, portName: string, dir: "in" | "out"): string | null => {
    const t = typeOf.get(nodeId);
    if (!t) return null;
    const def = getNodeDef(t);
    const id = migratePort(t, portName, dir);
    const port = (dir === "in" ? def.inputs : def.outputs).find((p) => p.id === id);
    return port ? portHandleId(port.id, port.type) : null;
  };

  const seen = new Set<string>();
  const edges: RFEdge[] = [];
  for (const e of graph.edges) {
    if (!typeOf.has(e.from) || !typeOf.has(e.to)) continue;
    const sh = handleOf(e.from, e.fromPort, "out");
    const th = handleOf(e.to, e.toPort, "in");
    if (!sh || !th) continue;
    // 老图里 video/audio 两条线会折叠成同一对端口，去重避免重复边
    const key = `${e.from}|${sh}|${e.to}|${th}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ id: e.id || key, source: e.from, sourceHandle: sh, target: e.to, targetHandle: th });
  }
  return { nodes, edges };
}
