// 表单式「自定义节点」：用户在界面上填个表就能定义出一种**新的节点类型**
// （标题 / 端口 / 参数 / 编译模板），存成 JSON 落在 app_config_dir/custom_nodes/<id>.json，
// 启动时读回来注入 NODE_DEFS，于是它和内置节点一样出现在左侧面板、能连线、能编译。
//
// 与内置的「自定义滤镜」节点（filter.custom）的区别：那个只是**一次性**写一段滤镜串，
// 这里定义的是**可复用、带参数表单、可持久化**的节点类型。
import { invoke } from "@tauri-apps/api/core";
import type { CustomCompile, NodeDef, ParamDef, Port } from "./graph.ts";
import { NODE_DEFS } from "./nodes.ts";

/** 自定义节点的参数定义（内置 ParamDef 的子集，够表单用即可） */
export interface CustomNodeParam {
  key: string;
  label: string;
  type: "text" | "number" | "select" | "bool" | "path";
  default: unknown;
  options?: { value: string; label: string }[];
  hint?: string;
}

export interface CustomNodePort {
  id: string;
  type: "media";
  label?: string;
}

export interface CustomNodeDef {
  /** 必须以 custom. 开头，同时也是磁盘上的文件名 */
  id: string;
  title: string;
  category: "source" | "process" | "output";
  description?: string;
  inputs: CustomNodePort[];
  outputs: CustomNodePort[];
  params: CustomNodeParam[];
  compile: CustomCompile;
}

/** 后端返回的原始条目：{id, json} */
interface CustomNodeItem {
  id: string;
  json: string;
}

export const CUSTOM_PREFIX = "custom.";

export function isCustomType(type: string): boolean {
  return type.startsWith(CUSTOM_PREFIX);
}

/** 由标题生成一个合法 id：custom.<小写字母数字下划线> */
export function makeCustomId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return CUSTOM_PREFIX + (slug || `node_${Date.now().toString(36)}`);
}

/** 空白模板，供编辑器「新建」用 */
export function emptyCustomDef(): CustomNodeDef {
  return {
    id: "",
    title: "",
    category: "process",
    description: "",
    inputs: [{ id: "in", type: "media" }],
    outputs: [{ id: "out", type: "media" }],
    params: [],
    compile: { template: "filter", filter: "", appliesTo: "video" },
  };
}

/**
 * 补齐模板必需的参数：源模板要有 path，输出模板要有 path + ext。
 * 用户在表单里不用自己加这两个，编译器却一定要能读到。
 */
export function normalizeCustomDef(def: CustomNodeDef): CustomNodeDef {
  const template = def.compile?.template ?? "filter";
  const params = (def.params ?? []).filter((p) => p && String(p.key ?? "").trim());
  const ensure = (p: CustomNodeParam) => {
    if (!params.some((x) => x.key === p.key)) params.push(p);
  };
  if (template === "source") ensure({ key: "path", label: "文件路径", type: "path", default: "" });
  if (template === "output") {
    ensure({ key: "path", label: "输出路径", type: "path", default: "output.mp4" });
    ensure({ key: "ext", label: "扩展名(不含点)", type: "text", default: "mp4" });
  }
  return {
    ...def,
    params,
    inputs: def.inputs ?? [],
    outputs: def.outputs ?? [],
    compile: {
      template,
      filter: def.compile?.filter ?? "",
      appliesTo: def.compile?.appliesTo ?? "video",
    },
  };
}

const port = (id: string, label?: string, multi?: boolean): Port => ({ id, type: "media", label, multi });

/** CustomNodeDef → NodeDef（NODE_DEFS 里存的形状），端口按品类归一，保证编译器认得 */
export function toNodeDef(raw: CustomNodeDef): NodeDef {
  const def = normalizeCustomDef(raw);
  const list = (ports: CustomNodePort[], fallback: string): Port[] => {
    const seen = new Set<string>();
    const out: Port[] = [];
    ports.forEach((p, i) => {
      const id = String(p?.id ?? "").trim() || (i === 0 ? fallback : `${fallback}${i}`);
      if (seen.has(id)) return;
      seen.add(id);
      out.push(port(id, p?.label));
    });
    return out;
  };

  let inputs: Port[];
  let outputs: Port[];
  if (def.category === "source") {
    // 源节点固定「无输入 / 一个输出」，编译器按 source.file 的方式喂 -i
    inputs = [];
    outputs = [port("out", "输出")];
  } else if (def.category === "output") {
    // 输出节点固定「一个可多接的 in / 无输出」，编译器从 in 口取流
    inputs = [port("in", "输入(可接多条)", true)];
    outputs = [];
  } else {
    inputs = list(def.inputs, "in");
    if (!inputs.length) inputs = [port("in", "输入")];
    outputs = list(def.outputs, "out");
    if (!outputs.length) outputs = [port("out", "输出")];
  }

  const params: ParamDef[] = def.params.map((p) => ({
    key: p.key,
    label: p.label || p.key,
    type: p.type,
    default: p.default,
    options: p.type === "select" ? p.options ?? [] : undefined,
    hint: p.hint,
  }));

  return {
    type: def.id,
    title: def.title || def.id,
    category: def.category,
    subcategory: def.category === "process" ? "custom" : undefined,
    description: def.description,
    inputs,
    outputs,
    params,
    compile: def.compile,
  };
}

/**
 * 把自定义定义注入节点注册表。NODE_DEFS 是 const，但对象属性可写，
 * categoryOf / getNodeDef / 左侧面板读的都是它，注入后立刻生效。
 * 返回成功注入的定义，非法的（id 不合法）会被跳过而不是抛错。
 */
export function applyCustomNodes(defs: CustomNodeDef[]): CustomNodeDef[] {
  const ok: CustomNodeDef[] = [];
  for (const d of defs ?? []) {
    if (!d || typeof d.id !== "string" || !isCustomType(d.id)) continue;
    try {
      NODE_DEFS[d.id] = toNodeDef(d);
      ok.push(d);
    } catch {
      // 单个定义坏掉不影响其余节点
    }
  }
  return ok;
}

/** 从注册表里摘掉一个自定义节点（删除后调用，避免面板里还留着幽灵节点） */
export function unapplyCustomNode(id: string): void {
  if (isCustomType(id)) delete NODE_DEFS[id];
}

/**
 * 读取磁盘上的全部自定义节点。
 * 后端命令还没编进去（用户尚未重新 cargo build）时 invoke 会抛错，
 * 这里吞掉返回空数组，保证界面照常可用。
 */
export async function loadCustomNodes(): Promise<CustomNodeDef[]> {
  let items: CustomNodeItem[] = [];
  try {
    items = (await invoke<CustomNodeItem[]>("list_custom_nodes")) ?? [];
  } catch {
    return [];
  }
  const out: CustomNodeDef[] = [];
  for (const it of items) {
    try {
      const d = JSON.parse(it.json) as CustomNodeDef;
      if (d && typeof d === "object") out.push({ ...d, id: String(d.id || it.id) });
    } catch {
      // 单个文件坏了就跳过
    }
  }
  return out;
}

export async function saveCustomNode(def: CustomNodeDef): Promise<void> {
  const d = normalizeCustomDef(def);
  await invoke("save_custom_node", { id: d.id, json: JSON.stringify(d, null, 2) });
}

export async function deleteCustomNode(id: string): Promise<void> {
  await invoke("delete_custom_node", { id });
}
