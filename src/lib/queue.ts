// 队列项数据模型（App 与 QueuePanel 共用）
import type { Graph } from "./graph.ts";

export interface QueueItem {
  id: string;
  /** 入队时的图快照，与画布后续编辑解耦 */
  graph: Graph;
  /** 源节点 id -> 文件路径（批量时逐个替换） */
  sourceMap: Record<string, string>;
  index: number;
  total: number;
  status: "waiting" | "running" | "done" | "error" | "skipped";
  jobId?: string;
  progress: number;
  msg?: string;
  /** 实际写出的文件路径，完成后可用于定位 */
  outPath?: string;
  /** 仅当【多个任务输出到同一路径】时才设置的序号（1-based）；用于给冲突路径加 _001/_002 防覆盖。未设置表示无需加序号。 */
  dupIndex?: number;
  /** 入队时预生成的 ffmpeg 命令预览，便于排查"为什么没动静" */
  cmd?: string;
  /** 运行期实时收集的 ffmpeg stderr 行（用于队列里直接看运行状态） */
  log?: string[];
  /** 完成后的完整 stderr（失败排查 / 详细输出） */
  stderr?: string;
}

export function fileName(p: string): string {
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 多文件批量时，在扩展名前插序号，避免互相覆盖 */
export function injectIndex(p: string, i: number): string {
  const dot = p.lastIndexOf(".");
  const idx = String(i).padStart(3, "0");
  if (dot <= 0) return `${p}_${idx}`;
  return `${p.slice(0, dot)}_${idx}${p.slice(dot)}`;
}
