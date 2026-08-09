// 自定义节点：分类色标题 + 参数摘要 + 左右端口 + 右上角删除叉。
// 端口命中区做成 20×20 的透明方块（视觉只有 10px 圆点），且节点容器**不能** overflow:hidden，
// 否则伸到节点外面的 Handle 会被裁掉——那正是之前"鼠标点不到端口"的根因。
import { memo, useState } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { NodeDef } from "../lib/graph.ts";
import { getNodeDef } from "../lib/nodes.ts";
import { portHandleId, type OpNodeData } from "../lib/graphBridge.ts";
import { useNodeActions } from "../lib/nodeActions.ts";

const CAT_COLOR: Record<string, string> = {
  source: "#3b82f6",
  process: "#10b981",
  output: "#ef4444",
};

const HIT = 20; // 端口命中区边长
const DOT = 11; // 端口可见圆点直径
const ROW = 22; // 端口行高

function fileName(p: string): string {
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function fmtTime(v: unknown): string {
  const s = Math.max(0, Number(v) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${(Math.round(r * 10) / 10).toFixed(r % 1 ? 1 : 0).padStart(r < 10 ? 2 : 1, "0")}`;
}

function summarize(def: NodeDef, params: Record<string, unknown>): string {
  const f = (s: unknown) => fileName(String(s));
  switch (def.type) {
    case "source.file":
      return params.path ? f(params.path) : "未选择文件";
    case "source.image":
      return params.path ? f(params.path) : "未选图片";
    case "source.audio":
      return params.path ? f(params.path) : "未选音频";
    case "iterator.source": {
      const files = Array.isArray(params.files) ? (params.files as unknown[]) : [];
      return files.length ? `文件 ×${files.length}` : "未选择文件";
    }
    case "filter.scale":
      return `${params.width}×${params.height}`;
    case "filter.crop":
      return `${params.w}×${params.h} @${params.x},${params.y}`;
    case "filter.pad":
      return `${params.w}×${params.h} @${params.x},${params.y}`;
    case "filter.fade": {
      const fi = Number(params.fadeIn) || 0;
      const fo = Number(params.fadeOut) || 0;
      const parts = [fi > 0 ? `淡入${fi}s` : "", fo > 0 ? `淡出${fo}s` : ""].filter(Boolean);
      return parts.length ? parts.join(" ") : "无渐变";
    }
    case "filter.eq":
      return `亮${Number(params.brightness) || 0} 饱${Number(params.saturation) || 1} 色相${Number(params.hue) || 0}`;
    case "filter.deinterlace":
      return `${params.deint === "none" ? "不" : ""}去隔行 · ${params.denoise === "none" ? "不" : "已"}降噪`;
    case "filter.reverse":
      return "画面与声音倒序";
    case "filter.subtitle":
      return `${params.mode === "soft" ? "软字幕" : "硬烧录"}${params.file ? " · " + fileName(String(params.file)) : " · 未选字幕"}`;
    case "filter.split":
      return "视频 / 音频 分两路";
    case "filter.trim":
      return Number(params.end) > Number(params.start)
        ? `${fmtTime(params.start)} → ${fmtTime(params.end)}`
        : `${fmtTime(params.start)} → 结尾`;
    case "filter.rotate": {
      const a = String(params.angle ?? "0");
      const fl = String(params.flip ?? "none");
      const parts = [a === "0" ? "" : `${a}°`, fl === "h" ? "水平镜像" : fl === "v" ? "垂直镜像" : ""].filter(Boolean);
      return parts.length ? parts.join(" + ") : "无变化";
    }
    case "filter.overlay":
      return `叠加 · ${{ tl: "左上", tr: "右上", bl: "左下", br: "右下", center: "居中", custom: "自定义" }[String(params.pos)] ?? ""}`;
    case "filter.concat":
      return "按连线顺序拼接";
    case "filter.amix":
      return `混音 · ${{ first: "第一路时长", longest: "最长", shortest: "最短" }[String(params.duration)] ?? ""}`;
    case "filter.volume": {
      const mode = String(params.mode ?? "gain");
      if (mode === "loudnorm") return "响度归一化";
      if (mode === "denoise") return "降噪";
      return `${Number(params.gain) > 0 ? "+" : ""}${params.gain} dB`;
    }
    case "filter.text_watermark":
      return params.text ? String(params.text) : "文字水印";
    case "filter.mask":
      return `${{ delogo: "邻域修复", blur: "模糊", solid: "色块" }[String(params.mode)] ?? ""} ${params.w}×${params.h}`;
    case "filter.speed":
      return `${params.factor}× 速度`;
    case "filter.remux":
      return `→ .${params.container}`;
    case "filter.custom":
      return params.chain ? String(params.chain) : "自定义滤镜串";
    case "filter.encode": {
      const v = String(params.vcodec ?? "libx264");
      const a = String(params.acodec ?? "aac");
      const q = v === "copy" || v === "none" ? "" : ` CRF${params.crf}`;
      return `${v === "none" ? "无画面" : v}${q} · ${a === "none" ? "无声" : a}`;
    }
    case "output.format": {
      const c = String(params.container ?? "mp4");
      if (c === "gif") return `.gif · ${params.gifFps}fps${Number(params.gifWidth) > 0 ? ` ${params.gifWidth}px` : ""}`;
      return `.${c}${params.faststart === false ? "" : " · 快启动"}`;
    }
    case "output.path": {
      const naming = String(params.naming ?? "source");
      const e = String(params.ext ?? "").trim();
      const tail = e ? `.${e.replace(/^\./, "")}` : "（跟随格式节点）";
      if (naming === "manual") return f(params.path || "output.mp4");
      return naming === "source" ? `源目录 ${params.suffix}${tail}` : `规则 ${tail}`;
    }
    case "sink.file": {
      const naming = String(params.naming ?? "manual");
      const info =
        naming === "manual"
          ? f(params.path || "output.mp4")
          : naming === "source"
            ? `源目录 ${params.suffix}.${params.ext}`
            : `规则 .${params.ext}`;
      return `${info} · ${params.vcodec}`;
    }
    default:
      return "";
  }
}

function PortDot({ color }: { color: string }) {
  return (
    <div
      style={{
        pointerEvents: "none",
        position: "absolute",
        left: (HIT - DOT) / 2,
        top: (HIT - DOT) / 2,
        width: DOT,
        height: DOT,
        borderRadius: DOT,
        background: color,
        border: "2px solid #fff",
        boxShadow: "0 0 0 1px rgba(15,23,42,0.35)",
      }}
    />
  );
}

const handleBase: React.CSSProperties = {
  width: HIT,
  height: HIT,
  background: "transparent",
  border: "none",
  borderRadius: HIT,
  cursor: "crosshair",
};

function FlowNodeComp({ id, data, selected }: NodeProps) {
  const d = data as OpNodeData;
  const def = getNodeDef(d.nodeType);
  const cat = CAT_COLOR[def.category] ?? "#64748b";
  const { onDelete } = useNodeActions();
  const [hover, setHover] = useState(false);
  const rows = Math.max(def.inputs.length, def.outputs.length);

  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        position: "relative",
        minWidth: 168,
        borderRadius: 10,
        background: "#fff",
        border: `2px solid ${selected ? "#2563eb" : "#e2e8f0"}`,
        boxShadow: selected ? "0 0 0 3px rgba(37,99,235,0.15)" : "0 1px 3px rgba(0,0,0,0.12)",
        fontFamily: "system-ui",
        paddingBottom: 6,
      }}
    >
      <div
        style={{
          background: cat,
          color: "#fff",
          padding: "5px 10px",
          fontSize: 12,
          fontWeight: 600,
          borderRadius: "8px 8px 0 0",
        }}
      >
        {def.title}
      </div>

      {(hover || selected) && (
        <button
          className="nodrag nopan"
          title="删除此节点"
          onClick={(e) => {
            e.stopPropagation();
            onDelete(id);
          }}
          style={{
            position: "absolute",
            top: -9,
            right: -9,
            width: 19,
            height: 19,
            lineHeight: "15px",
            textAlign: "center",
            borderRadius: 10,
            border: "1.5px solid #fff",
            background: "#ef4444",
            color: "#fff",
            fontSize: 12,
            fontWeight: 700,
            cursor: "pointer",
            padding: 0,
            boxShadow: "0 1px 4px rgba(0,0,0,0.28)",
            zIndex: 10,
          }}
        >
          ×
        </button>
      )}

      <div style={{ padding: "6px 10px 4px", fontSize: 11, color: "#475569" }}>{summarize(def, d.params)}</div>

      <div style={{ position: "relative" }}>
        {Array.from({ length: rows }).map((_, i) => {
          const ip = def.inputs[i];
          const op = def.outputs[i];
          return (
            <div key={i} style={{ position: "relative", height: ROW, display: "flex", alignItems: "center" }}>
              {ip && (
                <>
                  <Handle
                    type="target"
                    position={Position.Left}
                    id={portHandleId(ip.id, ip.type)}
                    isConnectableEnd
                    style={{ ...handleBase, left: -HIT / 2 }}
                  >
                    <PortDot color="#0ea5e9" />
                  </Handle>
                  <span style={{ fontSize: 10, color: "#64748b", paddingLeft: 12 }}>{ip.label}</span>
                </>
              )}
              {op && (
                <>
                  <span style={{ fontSize: 10, color: "#64748b", marginLeft: "auto", paddingRight: 12 }}>
                    {op.label}
                  </span>
                  <Handle
                    type="source"
                    position={Position.Right}
                    id={portHandleId(op.id, op.type)}
                    isConnectableStart
                    style={{ ...handleBase, right: -HIT / 2 }}
                  >
                    <PortDot color="#22c55e" />
                  </Handle>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const FlowNode = memo(FlowNodeComp);
