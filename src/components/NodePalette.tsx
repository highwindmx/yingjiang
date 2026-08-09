// 左侧节点面板：按分类列出可添加节点，点击即在画布新增。
import { NODE_DEFS, SUB_GROUPS } from "../lib/nodes.ts";

const GROUPS: { cat: "source" | "process" | "output"; label: string }[] = [
  { cat: "source", label: "源" },
  { cat: "process", label: "处理" },
  { cat: "output", label: "输出" },
];

const btnStyle: React.CSSProperties = {
  display: "block",
  width: "100%",
  // 关键：box-sizing 默认 content-box 会让 width:100%+padding 超出父容器 → 横向滚动。
  // 设成 border-box 后按钮整体贴合侧栏宽度，padding 不再溢出。
  boxSizing: "border-box",
  textAlign: "left",
  padding: "4px 6px",
  marginBottom: 2,
  borderRadius: 6,
  border: "1px solid #e2e8f0",
  background: "#f8fafc",
  fontSize: 12,
  cursor: "pointer",
  color: "#334155",
  fontFamily: "system-ui",
  // 标题过长时压缩到侧栏宽度内，不撑破布局
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

function NodeBtn({
  def,
  onAdd,
  onDragStartType,
}: {
  def: (typeof NODE_DEFS)[string];
  onAdd: (type: string) => void;
  onDragStartType?: (t: string) => void;
}) {
  return (
    <div
      key={def.type}
      onClick={() => onAdd(def.type)}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("application/yjnode", def.type);
        e.dataTransfer.effectAllowed = "move";
        onDragStartType?.(def.type);
      }}
      style={{ ...btnStyle, cursor: "pointer" }}
      title={def.description}
    >
      {def.title}
    </div>
  );
}

export function NodePalette({
  onAdd,
  onDragStartType,
  onCollapse,
  onCustom,
}: {
  onAdd: (type: string) => void;
  onDragStartType?: (t: string) => void;
  onCollapse: () => void;
  onCustom: () => void;
}) {
  return (
    <div
      style={{
        width: 184,
        flexShrink: 0,
        borderRight: "1px solid #e2e8f0",
        background: "#fff",
        display: "flex",
        flexDirection: "column",
        height: "100%",
      }}
    >
      {/* 固定头部：标题 + 收缩按钮不随列表滚动 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 8px 6px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 700, color: "#334155" }}>新增节点</div>
        <button
          onClick={onCollapse}
          title="收起面板"
          style={{
            border: "1px solid #e2e8f0",
            background: "#f8fafc",
            borderRadius: 6,
            fontSize: 12,
            padding: "2px 7px",
            cursor: "pointer",
            color: "#475569",
          }}
        >
          ⟨
        </button>
      </div>

      {/* 固定区：提示 + 自定义节点入口（也不随列表滚动） */}
      <div style={{ padding: "7px 8px", borderBottom: "1px solid #f1f5f9", flexShrink: 0 }}>
        <div style={{ fontSize: 11, color: "#94a3b8", marginBottom: 7, lineHeight: 1.4 }}>
          点击节点即可添加到画布。
        </div>
        <button onClick={onCustom} style={customBtn}>
          ＋ 自定义节点
        </button>
      </div>

      {/* 可滚动内容区：按 paletteGroup(覆盖 category) 分组 */}
      <div style={{ flex: 1, overflowY: "auto", overflowX: "hidden", padding: 8, paddingTop: 6, fontFamily: "system-ui", boxSizing: "border-box" }}>
        {GROUPS.map((g) => {
          const defs = Object.values(NODE_DEFS).filter((d) => (d.paletteGroup ?? d.category) === g.cat);
          if (g.cat !== "process") {
            return (
              <div key={g.cat} style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 10, color: "#94a3b8", margin: "4px 0" }}>{g.label}</div>
                {defs.map((def) => (
                  <NodeBtn key={def.type} def={def} onAdd={onAdd} onDragStartType={onDragStartType} />
                ))}
              </div>
            );
          }
          // 处理节点再按 subcategory 细分组
          return (
            <div key={g.cat} style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 10, color: "#94a3b8", margin: "4px 0" }}>{g.label}</div>
              {SUB_GROUPS.map((sg) => {
                const subs = defs.filter((d) => (d.subcategory ?? "") === sg.key);
                if (!subs.length) return null;
                return (
                  <div key={sg.key} style={{ marginBottom: 6 }}>
                    <div style={{ fontSize: 9, color: "#cbd5e1", margin: "3px 0 2px", paddingLeft: 4 }}>{sg.label}</div>
                    {subs.map((def) => (
                      <NodeBtn key={def.type} def={def} onAdd={onAdd} onDragStartType={onDragStartType} />
                    ))}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const customBtn: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "5px 8px",
  borderRadius: 6,
  border: "1px solid #ddd6fe",
  background: "#f5f3ff",
  color: "#7c3aed",
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  fontFamily: "system-ui",
};
