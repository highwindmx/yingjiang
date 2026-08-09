// 预设中心：系统内置预设 + 我的预设（新建 / 重命名 / 删除 / 导入 / 导出）统一在这一个抽屉里。
// 画布的 .yjgraph 导入导出也收进来，顶栏不再单独放按钮。
import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BUILTIN_PRESETS, PRESET_CATEGORIES } from "../lib/presets.ts";
import type { Graph } from "../lib/graph.ts";

interface UserPreset {
  name: string;
  content: string;
}

/** 把 .yjgraph 文件内容解析成 Graph（兼容 {version,graph} 与裸 graph 两种写法） */
function parseGraph(content: string): Graph {
  const parsed = JSON.parse(content);
  const graph = (parsed?.graph ?? parsed) as Graph;
  if (!graph?.nodes) throw new Error("内容不是合法的节点图");
  return graph;
}

function wrap(graph: Graph): string {
  return JSON.stringify({ version: 2, graph }, null, 2);
}

/** 从路径里取文件名（去掉扩展名），当作预设的默认名字 */
function fileStem(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.[^.]+$/, "") || "导入的预设";
}

export function PresetPanel({
  open,
  onClose,
  onApply,
  currentGraph,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  onApply: (graph: Graph, label: string, mode?: "replace" | "add") => void;
  currentGraph: () => Graph;
  onToast: (msg: string) => void;
}) {
  const [mine, setMine] = useState<UserPreset[]>([]);
  const [q, setQ] = useState("");
  /** 载入预设的方式：replace=清空画布后载入；add=追加到现有画布 */
  const [mergeMode, setMergeMode] = useState<"replace" | "add">("replace");

  const refresh = useCallback(() => {
    invoke<UserPreset[]>("list_presets")
      .then(setMine)
      .catch(() => setMine([]));
  }, []);

  useEffect(() => {
    if (open) {
      setQ("");
      setMergeMode("replace");
      refresh();
    }
  }, [open, refresh]);

  // Esc 关闭
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, [open, onClose]);

  const kw = q.trim().toLowerCase();
  const builtins = useMemo(
    () => (kw ? BUILTIN_PRESETS.filter((p) => p.name.toLowerCase().includes(kw) || p.desc.toLowerCase().includes(kw)) : BUILTIN_PRESETS),
    [kw]
  );
  const users = useMemo(() => (kw ? mine.filter((p) => p.name.toLowerCase().includes(kw)) : mine), [kw, mine]);

  // 系统预设按 category 分组展示（搜索时分组依旧生效，空组自动跳过）
  const grouped = useMemo(() => {
    const order = PRESET_CATEGORIES.map((c) => c.key);
    const map = new Map<string, typeof builtins>();
    for (const p of builtins) {
      const key = p.category && order.includes(p.category) ? p.category : "other";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(p);
    }
    const sections: { key: string; label: string; items: typeof builtins }[] = [];
    for (const c of PRESET_CATEGORIES) {
      if (map.has(c.key)) sections.push({ key: c.key, label: c.label, items: map.get(c.key)! });
    }
    if (map.has("other")) sections.push({ key: "other", label: "其他", items: map.get("other")! });
    return sections;
  }, [builtins]);

  const applyUser = (p: UserPreset) => {
    try {
      onApply(parseGraph(p.content), p.name, mergeMode);
      if (mergeMode === "replace") onClose();
    } catch (e) {
      window.alert(`载入失败：${(e as Error).message}`);
    }
  };

  // ── 我的预设：增 / 删 / 改名 ───────────────────────────────────────────
  const saveCurrent = async () => {
    const name = window.prompt("给这个预设起个名字：", "我的流水线");
    if (!name) return;
    try {
      await invoke("save_preset", { name, content: wrap(currentGraph()) });
      onToast(`已保存预设「${name}」`);
      refresh();
    } catch (e) {
      window.alert(`保存失败：${String(e)}`);
    }
  };

  const del = async (name: string) => {
    if (!window.confirm(`删除预设「${name}」？`)) return;
    try {
      await invoke("delete_preset", { name });
      onToast(`已删除「${name}」`);
      refresh();
    } catch (e) {
      window.alert(`删除失败：${String(e)}`);
    }
  };

  // 后端没有 rename 命令：先按新名字存一份，成功后再删旧的（顺序反过来会有丢失风险）
  const rename = async (p: UserPreset) => {
    const next = window.prompt("改成什么名字？", p.name);
    if (!next || next === p.name) return;
    if (mine.some((x) => x.name === next)) {
      window.alert(`已经有叫「${next}」的预设了。`);
      return;
    }
    try {
      await invoke("save_preset", { name: next, content: p.content });
      await invoke("delete_preset", { name: p.name });
      onToast(`已改名为「${next}」`);
      refresh();
    } catch (e) {
      window.alert(`改名失败：${String(e)}`);
      refresh();
    }
  };

  // ── 文件往来 ──────────────────────────────────────────────────────────
  /** 选一个 .yjgraph 存进「我的预设」 */
  const importAsPreset = async () => {
    try {
      const r = await invoke<{ path: string; content: string } | null>("open_graph_file");
      if (!r) return;
      parseGraph(r.content); // 先校验，别把坏文件塞进预设目录
      const name = window.prompt("存成什么名字？", fileStem(r.path));
      if (!name) return;
      await invoke("save_preset", { name, content: r.content });
      onToast(`已导入预设「${name}」`);
      refresh();
    } catch (e) {
      window.alert(`导入失败：${(e as Error).message ?? String(e)}`);
    }
  };

  /** 把某个用户预设导出成 .yjgraph 文件 */
  const exportPreset = async (p: UserPreset) => {
    try {
      const path = await invoke<string | null>("save_graph_file", { content: p.content, defaultName: `${p.name}.yjgraph` });
      if (path) onToast(`已导出到 ${path}`);
    } catch (e) {
      window.alert(`导出失败：${String(e)}`);
    }
  };

  /** 在系统文件管理器里打开「我的预设」目录 */
  const openPresetsFolder = async () => {
    try {
      await invoke("open_presets_folder");
    } catch (e) {
      window.alert(`打开失败：${String(e)}`);
    }
  };

  if (!open) return null;

  return (
    <div onPointerDown={onClose} style={backdrop}>
      <div onPointerDown={(e) => e.stopPropagation()} style={drawer}>
        <div style={header}>
          <strong style={{ fontSize: 14, color: "#1e293b" }}>预设</strong>
          <span style={{ fontSize: 11, color: "#94a3b8" }}>一键铺好整条流水线</span>
          <button onClick={onClose} title="关闭" style={closeBtn}>
            ✕
          </button>
        </div>

        <div style={{ padding: "10px 12px 0" }}>
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索预设名称…"
            style={searchInput}
          />

          {/* 载入方式：替换 / 追加 */}
          <div style={segWrap}>
            <button
              onClick={() => setMergeMode("replace")}
              style={mergeMode === "replace" ? segOn : segOff}
            >
              载入时清空画布
            </button>
            <button onClick={() => setMergeMode("add")} style={mergeMode === "add" ? segOn : segOff}>
              追加到画布
            </button>
          </div>
          <div style={mergeMode === "replace" ? warnBar : infoBar}>
            {mergeMode === "replace"
              ? "⚠ 载入预设会先清空当前画布"
              : "＋ 预设节点会追加到现有画布（不清除已有节点）"}
          </div>

          {/* 顶部三个动作按钮 */}
          <div style={groupLabel}>操作</div>
          <button onClick={saveCurrent} style={primaryBtn}>
            ＋ 保存画布为预设
          </button>
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            <button onClick={importAsPreset} style={{ ...ghostBtn, flex: 1 }}>
              导入预设文件
            </button>
            <button onClick={openPresetsFolder} style={{ ...ghostBtn, flex: 1 }}>
              打开预设文件夹
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "4px 12px 14px" }}>
          <div style={groupTitle}>系统预设（{builtins.length}）</div>
          {builtins.length === 0 ? (
            <div style={emptyHint}>没有匹配的系统预设。</div>
          ) : (
            grouped.map((sec) => (
              <div key={sec.key}>
                <div style={catTitle}>{sec.label}（{sec.items.length}）</div>
                {sec.items.map((p) => (
                  <button
                    key={p.name}
                    onClick={() => {
                      onApply(p.graph, p.name, mergeMode);
                      if (mergeMode === "replace") onClose();
                    }}
                    style={rowBtn}
                  >
                    <div style={{ fontSize: 12.5, color: "#1e293b", fontWeight: 600 }}>{p.name}</div>
                    <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 2, lineHeight: 1.45 }}>{p.desc}</div>
                  </button>
                ))}
              </div>
            ))
          )}

          <div style={groupTitle}>我的预设（{users.length}）</div>
          {users.length === 0 ? (
            <div style={emptyHint}>{kw ? "没有匹配的自定义预设。" : "还没有。用上面的按钮把当前画布存成预设。"}</div>
          ) : (
            users.map((p) => (
              <div key={p.name} style={userRow}>
                <button onClick={() => applyUser(p)} style={{ ...rowBtn, flex: 1, marginBottom: 0 }} title="点击载入到画布">
                  <div style={{ fontSize: 12.5, color: "#1e293b", fontWeight: 600 }}>{p.name}</div>
                </button>
                <div style={{ display: "flex", gap: 2, paddingRight: 4, flexShrink: 0 }}>
                  <button onClick={() => exportPreset(p)} style={miniBtn} title="导出为 .yjgraph 文件">
                    导出
                  </button>
                  <button onClick={() => rename(p)} style={miniBtn} title="重命名">
                    重命名
                  </button>
                  <button onClick={() => del(p.name)} style={{ ...miniBtn, color: "#dc2626" }} title="删除">
                    删除
                  </button>
                </div>
              </div>
            ))
          )}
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

const searchInput: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "6px 9px",
  borderRadius: 6,
  border: "1px solid #e2e8f0",
  fontSize: 12,
  fontFamily: "system-ui",
  color: "#334155",
  outline: "none",
};

const warnBar: React.CSSProperties = {
  fontSize: 10.5,
  color: "#b45309",
  background: "#fffbeb",
  border: "1px solid #fde68a",
  borderRadius: 6,
  padding: "5px 8px",
  margin: "8px 0",
};

const primaryBtn: React.CSSProperties = {
  width: "100%",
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
  padding: "6px 8px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#fff",
  color: "#334155",
  fontSize: 11.5,
  cursor: "pointer",
  fontFamily: "system-ui",
};

const segWrap: React.CSSProperties = {
  display: "flex",
  gap: 0,
  marginTop: 8,
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  overflow: "hidden",
};

const segOn: React.CSSProperties = {
  flex: 1,
  padding: "6px 8px",
  border: "none",
  background: "#2563eb",
  color: "#fff",
  fontSize: 11.5,
  fontWeight: 600,
  cursor: "pointer",
  fontFamily: "system-ui",
};

const segOff: React.CSSProperties = {
  flex: 1,
  padding: "6px 8px",
  border: "none",
  background: "#fff",
  color: "#475569",
  fontSize: 11.5,
  cursor: "pointer",
  fontFamily: "system-ui",
};

const infoBar: React.CSSProperties = {
  fontSize: 10.5,
  color: "#047857",
  background: "#ecfdf5",
  border: "1px solid #a7f3d0",
  borderRadius: 6,
  padding: "5px 8px",
  margin: "8px 0",
};

const groupLabel: React.CSSProperties = {
  fontSize: 10,
  color: "#94a3b8",
  fontWeight: 600,
  letterSpacing: 0.4,
  marginTop: 12,
  marginBottom: 5,
};

const groupTitle: React.CSSProperties = {
  fontSize: 10.5,
  color: "#7c3aed",
  fontWeight: 600,
  padding: "12px 2px 5px",
  letterSpacing: 0.4,
};

const catTitle: React.CSSProperties = {
  fontSize: 10,
  color: "#64748b",
  fontWeight: 600,
  padding: "8px 2px 3px",
  borderTop: "1px solid #f1f5f9",
  marginTop: 4,
};

const emptyHint: React.CSSProperties = {
  fontSize: 11,
  color: "#94a3b8",
  padding: "2px 2px 6px",
  lineHeight: 1.6,
};

const rowBtn: React.CSSProperties = {
  display: "block",
  width: "100%",
  textAlign: "left",
  padding: "7px 9px",
  marginBottom: 3,
  borderRadius: 6,
  border: "1px solid transparent",
  background: "#f8fafc",
  cursor: "pointer",
  fontFamily: "system-ui",
};

const userRow: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  background: "#f8fafc",
  borderRadius: 6,
  marginBottom: 3,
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
