// 自定义节点编辑器：填个表就能造出一种**新的节点类型**，存成 JSON 持久化，
// 保存后立刻出现在左侧面板里，和内置节点一样能连线、能编译。
// 视觉沿用预设抽屉（PresetPanel）的样式。
import { useCallback, useEffect, useState } from "react";
import {
  applyCustomNodes,
  deleteCustomNode,
  emptyCustomDef,
  loadCustomNodes,
  makeCustomId,
  saveCustomNode,
  unapplyCustomNode,
  type CustomNodeDef,
  type CustomNodeParam,
} from "../lib/customNodes.ts";

type ParamType = CustomNodeParam["type"];
type Template = "filter" | "source" | "output";
type Category = "source" | "process" | "output";

/** 表单里的一行参数：默认值与选项都用字符串编辑，保存时再转成真正的类型 */
interface ParamRow {
  key: string;
  label: string;
  type: ParamType;
  def: string;
  options: string;
}

interface Draft {
  id: string;
  title: string;
  category: Category;
  description: string;
  inputs: string[];
  outputs: string[];
  params: ParamRow[];
  template: Template;
  filter: string;
  appliesTo: "video" | "audio" | "both";
}

/** "a:标签A, b:标签B" → 选项数组 */
function parseOptions(text: string): { value: string; label: string }[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(":");
      return i > 0 ? { value: s.slice(0, i).trim(), label: s.slice(i + 1).trim() } : { value: s, label: s };
    });
}

function optionsToText(opts?: { value: string; label: string }[]): string {
  return (opts ?? []).map((o) => (o.label && o.label !== o.value ? `${o.value}:${o.label}` : o.value)).join(", ");
}

function toDraft(def: CustomNodeDef): Draft {
  return {
    id: def.id ?? "",
    title: def.title ?? "",
    category: def.category ?? "process",
    description: def.description ?? "",
    inputs: (def.inputs ?? []).map((p) => p.id),
    outputs: (def.outputs ?? []).map((p) => p.id),
    params: (def.params ?? []).map((p) => ({
      key: p.key,
      label: p.label ?? "",
      type: p.type ?? "text",
      def: p.default === undefined || p.default === null ? "" : String(p.default),
      options: optionsToText(p.options),
    })),
    template: def.compile?.template ?? "filter",
    filter: def.compile?.filter ?? "",
    appliesTo: def.compile?.appliesTo ?? "video",
  };
}

function toDef(d: Draft): CustomNodeDef {
  const params: CustomNodeParam[] = d.params
    .filter((r) => r.key.trim())
    .map((r) => ({
      key: r.key.trim(),
      label: r.label.trim() || r.key.trim(),
      type: r.type,
      default: r.type === "number" ? Number(r.def) || 0 : r.type === "bool" ? r.def === "true" : r.def,
      options: r.type === "select" ? parseOptions(r.options) : undefined,
    }));
  return {
    id: d.id.trim() || makeCustomId(d.title),
    title: d.title.trim() || d.id.trim(),
    category: d.category,
    description: d.description.trim() || undefined,
    inputs: d.inputs.filter((s) => s.trim()).map((id) => ({ id: id.trim(), type: "media" as const })),
    outputs: d.outputs.filter((s) => s.trim()).map((id) => ({ id: id.trim(), type: "media" as const })),
    params,
    compile: { template: d.template, filter: d.filter, appliesTo: d.appliesTo },
  };
}

export function CustomNodeEditor({
  open,
  onClose,
  onChanged,
  onRemovedType,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  /** 节点库变了，画布 / 面板需要重画 */
  onChanged: () => void;
  /** 某个节点类型被删了，画布上残留的实例要清掉 */
  onRemovedType: (type: string) => void;
  onToast: (msg: string) => void;
}) {
  const [list, setList] = useState<CustomNodeDef[]>([]);
  const [draft, setDraft] = useState<Draft>(() => toDraft(emptyCustomDef()));
  /** 正在编辑的是磁盘上已存在的哪一个（新建时为 null） */
  const [editingId, setEditingId] = useState<string | null>(null);
  /** 表单级必填校验：内联标红，不再用 alert 强行打断 */
  const [errors, setErrors] = useState<{ title?: string; filter?: string }>({});

  const refresh = useCallback(() => {
    loadCustomNodes().then((defs) => {
      setList(defs);
      applyCustomNodes(defs);
      onChanged();
    });
  }, [onChanged]);

  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);

  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, [open, onClose]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const newDraft = () => {
    setDraft(toDraft(emptyCustomDef()));
    setEditingId(null);
    setErrors({});
  };

  const edit = (def: CustomNodeDef) => {
    setDraft(toDraft(def));
    setEditingId(def.id);
    setErrors({});
  };

  const save = async () => {
    const errs: { title?: string; filter?: string } = {};
    if (!draft.title.trim() && !draft.id.trim()) errs.title = "节点名称必填";
    if (draft.template === "filter" && !draft.filter.trim()) errs.filter = "滤镜模板必填，例如：gblur=sigma={sigma}";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const def = toDef(draft);
    if (!def.id.startsWith("custom.")) def.id = makeCustomId(def.id);
    if (!editingId && list.some((x) => x.id === def.id)) {
      window.alert(`已经有 id 为「${def.id}」的自定义节点了，换个名字或改一下 id。`);
      return;
    }
    try {
      await saveCustomNode(def);
      // 改了 id 相当于换了个节点类型：把旧的那份从磁盘和注册表里摘掉
      if (editingId && editingId !== def.id) {
        await deleteCustomNode(editingId).catch(() => {});
        unapplyCustomNode(editingId);
        onRemovedType(editingId);
      }
      applyCustomNodes([def]);
      onChanged();
      onToast(`已保存自定义节点「${def.title}」`);
      setEditingId(def.id);
      setDraft(toDraft(def));
      refresh();
    } catch (e) {
      window.alert(`保存失败：${String(e)}\n（如果提示命令不存在，说明 Rust 端还没重新编译）`);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm(`删除自定义节点「${id}」？画布上用到它的节点也会被移除。`)) return;
    try {
      await deleteCustomNode(id);
    } catch (e) {
      window.alert(`删除失败：${String(e)}`);
      return;
    }
    unapplyCustomNode(id);
    onRemovedType(id);
    onToast(`已删除「${id}」`);
    if (editingId === id) newDraft();
    refresh();
  };

  if (!open) return null;

  const portList = (which: "inputs" | "outputs") => (
    <div style={{ marginBottom: 6 }}>
      <div style={fieldLabel}>{which === "inputs" ? "输入端口" : "输出端口"}</div>
      {draft[which].map((id, i) => (
        <div key={i} style={{ display: "flex", gap: 4, marginBottom: 3 }}>
          <input
            value={id}
            onChange={(e) => {
              const next = [...draft[which]];
              next[i] = e.target.value;
              set(which, next);
            }}
            placeholder="端口 id，如 in / main"
            style={{ ...input, flex: 1 }}
          />
          <button
            onClick={() => set(which, draft[which].filter((_, k) => k !== i))}
            style={{ ...miniBtn, color: "#dc2626" }}
            title="删除这个端口"
          >
            ✕
          </button>
        </div>
      ))}
      <button onClick={() => set(which, [...draft[which], ""])} style={miniBtn}>
        ＋ 加一个端口
      </button>
    </div>
  );

  return (
    <div onPointerDown={onClose} style={backdrop}>
      <div onPointerDown={(e) => e.stopPropagation()} style={drawer}>
        <div style={header}>
          <strong style={{ fontSize: 14, color: "#1e293b" }}>自定义节点</strong>
          <span style={{ fontSize: 11, color: "#94a3b8" }}>填表造出属于自己的节点类型</span>
          <button onClick={onClose} title="关闭" style={closeBtn}>
            ✕
          </button>
        </div>

      <div style={{ flex: 1, overflowY: "auto", padding: "10px 12px 16px" }}>
        <button onClick={newDraft} style={newBtn}>＋ 新建节点</button>

        <div style={groupTitle}>已有的自定义节点（{list.length}）</div>
        {list.length === 0 ? (
          <div style={emptyHint}>还没有。用下面的表单造一个，保存后会出现在左侧「新增节点」面板里。</div>
        ) : (
          list.map((d) => (
            <div key={d.id} style={row}>
              <button onClick={() => edit(d)} style={{ ...rowBtn, flex: 1 }} title="点击载入到下面的表单编辑">
                <div style={{ fontSize: 12.5, color: "#1e293b", fontWeight: 600 }}>{d.title || d.id}</div>
                <div style={{ fontSize: 10.5, color: "#94a3b8", marginTop: 2 }}>
                  {d.id} · {d.compile?.template ?? "filter"}
                </div>
              </button>
              <button onClick={() => remove(d.id)} style={{ ...miniBtn, color: "#dc2626", marginRight: 4 }}>
                删除
              </button>
            </div>
          ))
        )}

        <div style={groupTitle}>{editingId ? `编辑「${draft.title || editingId}」` : "新建节点"}</div>

        <div style={fieldLabel}>
          名称 <span style={reqStar}>*</span>
        </div>
        <input
          value={draft.title}
          onChange={(e) => {
            set("title", e.target.value);
            setErrors((x) => ({ ...x, title: undefined }));
          }}
          placeholder="例如：我的高斯模糊"
          style={errors.title ? { ...input, borderColor: "#ef4444" } : input}
        />
        {errors.title && <div style={errMsg}>{errors.title}</div>}

          <div style={fieldLabel}>节点 id（留空按名称自动生成）</div>
          <input
            value={draft.id}
            onChange={(e) => set("id", e.target.value)}
            placeholder={draft.title ? makeCustomId(draft.title) : "custom.myblur"}
            style={input}
          />

          <div style={fieldLabel}>品类</div>
          <select
            value={draft.category}
            onChange={(e) => {
              const c = e.target.value as Category;
              set("category", c);
              // 品类与模板强绑定：选源/输出即意味着模板就是 source/output，处理即 filter
              set("template", c === "source" ? "source" : c === "output" ? "output" : "filter");
            }}
            style={input}
          >
            <option value="source">源（读文件）</option>
            <option value="process">处理（改画面/声音）</option>
            <option value="output">输出（落盘）</option>
          </select>

          <div style={fieldLabel}>说明（可选）</div>
          <input
            value={draft.description}
            onChange={(e) => set("description", e.target.value)}
            placeholder="鼠标悬停时显示的一句话"
            style={input}
          />

          <div style={fieldLabel}>编译模板</div>
          <select
            value={draft.template}
            onChange={(e) => {
              const t = e.target.value as Template;
              set("template", t);
              // 同上：模板决定品类，避免「处理节点却选了源模板」编译时直接报错
              set("category", t === "source" ? "source" : t === "output" ? "output" : "process");
            }}
            style={input}
          >
            <option value="filter">滤镜（走一段 ffmpeg 滤镜串）</option>
            <option value="source">源（按文件路径读入）</option>
            <option value="output">输出（写到指定文件）</option>
          </select>

          {draft.template === "filter" && (
            <>
              <div style={fieldLabel}>
                滤镜模板 <span style={reqStar}>*</span>
              </div>
              <textarea
                value={draft.filter}
                onChange={(e) => {
                  set("filter", e.target.value);
                  setErrors((x) => ({ ...x, filter: undefined }));
                }}
                placeholder="gblur=sigma={sigma}"
                rows={3}
                style={errors.filter ? { ...input, borderColor: "#ef4444", fontFamily: "monospace", resize: "vertical" } : { ...input, fontFamily: "monospace", resize: "vertical" }}
              />
              {errors.filter && <div style={errMsg}>{errors.filter}</div>}
              <div style={hint}>
                写不含 [0:v] 这类标签的滤镜串；<code>{"{参数key}"}</code> 会被同名参数的当前值替换（值会自动转义）。
              </div>
              <div style={fieldLabel}>作用于</div>
              <select
                value={draft.appliesTo}
                onChange={(e) => set("appliesTo", e.target.value as Draft["appliesTo"])}
                style={input}
              >
                <option value="video">仅画面</option>
                <option value="audio">仅声音</option>
                <option value="both">画面+声音</option>
              </select>
            </>
          )}
          {draft.template === "source" && <div style={hint}>会自动带一个「文件路径」参数，编译时按它 -i 读入。</div>}
          {draft.template === "output" && (
            <div style={hint}>会自动带「输出路径」「扩展名」两个参数，默认按 libx264 / aac 编码（写音频扩展名则只出声音）。</div>
          )}

          {draft.category === "process" ? (
            <>
              {portList("inputs")}
              {portList("outputs")}
            </>
          ) : (
            <div style={hint}>
              {draft.category === "source" ? "源节点固定为「无输入 / 一个输出」。" : "输出节点固定为「一个可多接的输入 / 无输出」。"}
            </div>
          )}

          <div style={fieldLabel}>参数</div>
          {draft.params.map((r, i) => {
            const upd = (patch: Partial<ParamRow>) => {
              const next = [...draft.params];
              next[i] = { ...next[i], ...patch };
              set("params", next);
            };
            return (
              <div key={i} style={paramBox}>
                <div style={{ display: "flex", gap: 4, marginBottom: 3 }}>
                  <input value={r.key} onChange={(e) => upd({ key: e.target.value })} placeholder="key" style={{ ...input, flex: 1, marginBottom: 0 }} />
                  <input value={r.label} onChange={(e) => upd({ label: e.target.value })} placeholder="显示名" style={{ ...input, flex: 1, marginBottom: 0 }} />
                  <button onClick={() => set("params", draft.params.filter((_, k) => k !== i))} style={{ ...miniBtn, color: "#dc2626" }}>
                    ✕
                  </button>
                </div>
                <div style={{ display: "flex", gap: 4 }}>
                  <select value={r.type} onChange={(e) => upd({ type: e.target.value as ParamType })} style={{ ...input, flex: 1, marginBottom: 0 }}>
                    <option value="text">文本</option>
                    <option value="number">数字</option>
                    <option value="select">下拉</option>
                    <option value="bool">开关</option>
                    <option value="path">文件路径</option>
                  </select>
                  <input value={r.def} onChange={(e) => upd({ def: e.target.value })} placeholder="默认值" style={{ ...input, flex: 1, marginBottom: 0 }} />
                </div>
                {r.type === "select" && (
                  <input
                    value={r.options}
                    onChange={(e) => upd({ options: e.target.value })}
                    placeholder="选项：a:标签A, b:标签B"
                    style={{ ...input, marginTop: 3, marginBottom: 0 }}
                  />
                )}
              </div>
            );
          })}
          <button
            onClick={() => set("params", [...draft.params, { key: "", label: "", type: "text", def: "", options: "" }])}
            style={miniBtn}
          >
            ＋ 加一个参数
          </button>

          <div style={{ display: "flex", gap: 6, marginTop: 14 }}>
            <button onClick={save} style={{ ...primaryBtn, flex: 1 }}>
              保存
            </button>
            {editingId && (
              <button onClick={() => remove(editingId)} style={{ ...ghostBtn, color: "#dc2626", borderColor: "#fecaca" }}>
                删除
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const backdrop: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(15,23,42,0.32)",
  zIndex: 1500,
  display: "flex",
  justifyContent: "flex-end",
  fontFamily: "system-ui",
};

const drawer: React.CSSProperties = {
  width: 400,
  maxWidth: "92vw",
  height: "100%",
  background: "#fff",
  borderLeft: "1px solid #e2e8f0",
  boxShadow: "-8px 0 28px rgba(15,23,42,0.18)",
  display: "flex",
  flexDirection: "column",
};

const header: React.CSSProperties = {
  height: 46,
  flexShrink: 0,
  borderBottom: "1px solid #e2e8f0",
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "0 12px",
};

const closeBtn: React.CSSProperties = {
  marginLeft: "auto",
  border: "none",
  background: "none",
  color: "#94a3b8",
  cursor: "pointer",
  fontSize: 13,
  padding: 4,
};

const input: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "5px 8px",
  marginBottom: 6,
  borderRadius: 6,
  border: "1px solid #e2e8f0",
  fontSize: 12,
  fontFamily: "system-ui",
  color: "#334155",
  outline: "none",
  background: "#fff",
};

const fieldLabel: React.CSSProperties = {
  fontSize: 10.5,
  color: "#64748b",
  margin: "6px 0 3px",
};

const hint: React.CSSProperties = {
  fontSize: 10.5,
  color: "#94a3b8",
  lineHeight: 1.6,
  margin: "0 0 6px",
};

const groupTitle: React.CSSProperties = {
  fontSize: 10.5,
  color: "#7c3aed",
  fontWeight: 600,
  padding: "10px 2px 5px",
  letterSpacing: 0.4,
};

const emptyHint: React.CSSProperties = {
  fontSize: 11,
  color: "#94a3b8",
  padding: "2px 2px 6px",
  lineHeight: 1.6,
};

const row: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  background: "#f8fafc",
  borderRadius: 6,
  marginBottom: 3,
};

const rowBtn: React.CSSProperties = {
  display: "block",
  textAlign: "left",
  padding: "7px 9px",
  borderRadius: 6,
  border: "1px solid transparent",
  background: "transparent",
  cursor: "pointer",
  fontFamily: "system-ui",
};

const paramBox: React.CSSProperties = {
  border: "1px solid #e2e8f0",
  borderRadius: 6,
  padding: 6,
  marginBottom: 5,
  background: "#f8fafc",
};

const primaryBtn: React.CSSProperties = {
  padding: "7px 10px",
  borderRadius: 6,
  border: "1px solid #2563eb",
  background: "#2563eb",
  color: "#fff",
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  fontFamily: "system-ui",
};

const ghostBtn: React.CSSProperties = {
  padding: "6px 10px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#fff",
  color: "#334155",
  fontSize: 11.5,
  cursor: "pointer",
  fontFamily: "system-ui",
};

const miniBtn: React.CSSProperties = {
  border: "1px solid #e2e8f0",
  background: "#fff",
  borderRadius: 5,
  color: "#64748b",
  fontSize: 10.5,
  padding: "3px 6px",
  cursor: "pointer",
  fontFamily: "system-ui",
};

const newBtn: React.CSSProperties = {
  width: "100%",
  padding: "7px 10px",
  borderRadius: 6,
  border: "1px solid #ddd6fe",
  background: "#f5f3ff",
  color: "#7c3aed",
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  fontFamily: "system-ui",
  marginBottom: 4,
};

const reqStar: React.CSSProperties = { color: "#ef4444", marginLeft: 2 };

const errMsg: React.CSSProperties = { fontSize: 10.5, color: "#ef4444", marginTop: 3 };
