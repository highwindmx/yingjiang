// 右侧参数面板：按 NodeDef 渲染表单，双向绑定到节点 data.params。
// 删除节点已改为画布节点右上角的小叉，这里不再放删除按钮。
import { useEffect, useRef, useState } from "react";
import type { Node } from "@xyflow/react";
import { getNodeDef } from "../lib/nodes.ts";
import type { OpNodeData } from "../lib/graphBridge.ts";
import type { CommandPreview, NodeFragment, OutputDesc } from "../lib/compile.ts";
import { invoke } from "@tauri-apps/api/core";

const inpStyle: React.CSSProperties = {
  width: "100%",
  padding: "5px 7px",
  border: "1px solid #cbd5e1",
  borderRadius: 6,
  fontSize: 12,
  boxSizing: "border-box",
  fontFamily: "system-ui",
};

// ── 时间工具：秒 ↔ mm:ss.xx ──────────────────────────────────────────────
export function parseTime(s: string): number {
  const t = s.trim();
  if (!t) return 0;
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const parts = t.split(":").map((x) => Number(x));
  if (parts.some((x) => Number.isNaN(x))) return NaN;
  return parts.reduce((acc, v) => acc * 60 + v, 0);
}

export function fmtTime(sec: number): string {
  const s = Math.max(0, sec || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s - h * 3600 - m * 60;
  const rs = r.toFixed(2).padStart(5, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${rs}` : `${m}:${rs}`;
}

/** 时间输入：可写 12.5 / 1:23 / 0:01:23.5，失焦或回车才提交，避免打字被打断 */
function TimeField({ value, onChange, invalid }: { value: number; onChange: (v: number) => void; invalid?: boolean }) {
  const [text, setText] = useState(() => fmtTime(value));
  const [bad, setBad] = useState(false);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(fmtTime(value));
  }, [value]);
  const commit = () => {
    const n = parseTime(text);
    if (Number.isNaN(n)) {
      setBad(true);
      return;
    }
    setBad(false);
    onChange(Math.max(0, n));
    setText(fmtTime(Math.max(0, n)));
  };
  return (
    <input
      type="text"
      value={text}
      placeholder="0:00.00 或 12.5"
      onFocus={() => (focused.current = true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        focused.current = false;
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      style={{ ...inpStyle, borderColor: bad || invalid ? "#ef4444" : "#cbd5e1", fontFamily: "monospace" }}
    />
  );
}

function renderInput(
  p: ReturnType<typeof getNodeDef>["params"][number],
  value: unknown,
  set: (v: unknown) => void,
  invalid = false
) {
  const st = invalid ? { ...inpStyle, borderColor: "#ef4444" } : inpStyle;
  const v = value ?? p.default;
  if (p.type === "select") {
    return (
      <select value={String(v)} onChange={(e) => set(e.target.value)} style={st}>
        {p.options!.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
  }
  if (p.type === "time") {
    return <TimeField value={Number(v) || 0} onChange={set} invalid={invalid} />;
  }
  if (p.type === "number") {
    return (
      <input
        type="number"
        value={Number(v)}
        min={p.min}
        max={p.max}
        step={p.step}
        onChange={(e) => set(Number(e.target.value))}
        style={st}
      />
    );
  }
  if (p.type === "bool") {
    return <input type="checkbox" checked={Boolean(v)} onChange={(e) => set(e.target.checked)} />;
  }
  if (p.type === "color") {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <input
          type="color"
          value={String(v)}
          onChange={(e) => set(e.target.value)}
          style={{ width: 36, height: 28, padding: 0, border: `1px solid ${invalid ? "#ef4444" : "#cbd5e1"}`, borderRadius: 6, background: "none" }}
        />
        <span style={{ fontSize: 11, color: "#64748b", fontFamily: "monospace" }}>{String(v)}</span>
      </div>
    );
  }
  if (p.type === "path") {
    return <PathInput value={String(v)} onChange={set} invalid={invalid} />;
  }
  if (p.type === "filelist") {
    return <FileListInput value={Array.isArray(v) ? (v as unknown[]).map(String) : []} onChange={set} invalid={invalid} />;
  }
  return <input type="text" value={String(v)} onChange={(e) => set(e.target.value)} style={st} />;
}

function PathInput({ value, onChange, invalid }: { value: string; onChange: (v: string) => void; invalid?: boolean }) {
  const open = useRef(false);
  return (
    <div style={{ display: "flex", gap: 6 }}>
      <input
        type="text"
        value={value}
        placeholder="点「浏览…」选择，或把文件拖到画布上的节点"
        onChange={(e) => onChange(e.target.value)}
        style={invalid ? { ...inpStyle, borderColor: "#ef4444" } : inpStyle}
        title={value}
      />
      <button
        type="button"
        disabled={open.current}
        onClick={async () => {
          open.current = true;
          try {
            const p = await invoke<string | null>("pick_file");
            if (p) onChange(p);
          } catch {
            /* 用户取消 */
          } finally {
            open.current = false;
          }
        }}
        style={{ ...inpStyle, width: "auto", whiteSpace: "nowrap", cursor: "pointer" }}
      >
        浏览…
      </button>
    </div>
  );
}

/** 多文件列表：迭代源用。选中的文件会在加入队列时被展开成 N 个任务 */
function FileListInput({ value, onChange, invalid }: { value: string[]; onChange: (v: string[]) => void; invalid?: boolean }) {
  const open = useRef(false);
  return (
    <div>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          type="button"
          disabled={open.current}
          onClick={async () => {
            open.current = true;
            try {
              const fs = await invoke<string[] | null>("pick_files");
              if (fs && fs.length) onChange(fs);
            } catch {
              /* 用户取消 */
            } finally {
              open.current = false;
            }
          }}
          style={invalid ? { ...inpStyle, flex: 1, whiteSpace: "nowrap", cursor: "pointer", borderColor: "#ef4444" } : { ...inpStyle, flex: 1, whiteSpace: "nowrap", cursor: "pointer" }}
        >
          选择多个文件
        </button>
        {value.length > 0 && (
          <button
            type="button"
            onClick={() => onChange([])}
            style={{ ...inpStyle, width: "auto", whiteSpace: "nowrap", cursor: "pointer", color: "#b91c1c" }}
          >
            清空
          </button>
        )}
      </div>
      <div style={{ fontSize: 11, color: value.length ? "#0369a1" : "#94a3b8", marginTop: 5 }}>
        已选 {value.length} 个文件
      </div>
      {value.length > 0 && (
        <div
          style={{
            maxHeight: 132,
            overflowY: "auto",
            marginTop: 5,
            border: "1px solid #e2e8f0",
            borderRadius: 6,
            background: "#f8fafc",
            padding: "4px 6px",
          }}
        >
          {value.map((f, i) => (
            <div
              key={`${f}-${i}`}
              title={f}
              style={{ fontSize: 10, color: "#475569", lineHeight: 1.6, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {i + 1}. {f.split(/[\\/]/).pop()}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 实时产物提示：让用户一眼看到「这个输出节点到底会吐出什么」 */
function OutputBanner({ desc }: { desc: OutputDesc }) {
  const none = desc.kind === "none";
  // 无声视频只是个事实说明（常常是你没接音轨 / 设了丢弃音频），不是报错，用柔和灰避免惊吓
  const soft = desc.kind === "silent-video";
  const border = none ? "#fed7aa" : soft ? "#e2e8f0" : "#bae6fd";
  const bg = none ? "#fff7ed" : soft ? "#f8fafc" : "#f0f9ff";
  const fg = none ? "#c2410c" : soft ? "#475569" : "#0369a1";
  return (
    <div style={{ marginBottom: 12 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          fontSize: 12,
          padding: "8px 10px",
          borderRadius: 6,
          border: `1px solid ${border}`,
          background: bg,
          color: fg,
        }}
      >
        <span style={{ fontSize: 10, opacity: 0.75, whiteSpace: "nowrap" }}>{soft ? "将输出" : "将输出"}</span>
        <strong style={{ fontWeight: 600 }}>{desc.label}</strong>
      </div>
      {desc.warn && <div style={{ fontSize: 10, color: "#b45309", marginTop: 4, lineHeight: 1.4 }}>⚠ {desc.warn}</div>}
    </div>
  );
}

interface MediaInfo {
  duration: number;
  width: number;
  height: number;
  has_audio: boolean;
}

/** 单条轨道 + 左右两个拖块的区间滑块（用于时长剪切的起止） */
function DualRangeSlider({
  min,
  max,
  step,
  start,
  end,
  onChange,
}: {
  min: number;
  max: number;
  step: number;
  start: number;
  end: number;
  onChange: (s: number, e: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<"start" | "end" | null>(null);
  const cb = useRef(onChange);
  cb.current = onChange;
  const pct = (v: number) => ((v - min) / (max - min)) * 100;
  const valFromX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return min;
    const r = el.getBoundingClientRect();
    let p = (clientX - r.left) / r.width;
    p = Math.min(1, Math.max(0, p));
    let v = min + p * (max - min);
    v = Math.round(v / step) * step;
    return Math.min(max, Math.max(min, v));
  };
  const onTrackDown = (e: React.PointerEvent) => {
    const v = valFromX(e.clientX);
    const which = Math.abs(v - start) <= Math.abs(v - end) ? "start" : "end";
    dragging.current = which;
    if (which === "start") cb.current(Math.min(v, end - step), end);
    else cb.current(start, Math.max(v, start + step));
  };
  const onHandleDown = (which: "start" | "end") => (e: React.PointerEvent) => {
    e.stopPropagation();
    dragging.current = which;
  };
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!dragging.current) return;
      const v = valFromX(e.clientX);
      if (dragging.current === "start") cb.current(Math.min(v, end - step), end);
      else cb.current(start, Math.max(v, start + step));
    };
    const up = () => {
      dragging.current = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, [start, end, step, min, max]);

  const thumb: React.CSSProperties = {
    position: "absolute",
    top: "50%",
    width: 16,
    height: 16,
    marginTop: -8,
    marginLeft: -8,
    borderRadius: "50%",
    background: "#2563eb",
    border: "2px solid #fff",
    boxShadow: "0 1px 4px rgba(0,0,0,0.3)",
    cursor: "grab",
    touchAction: "none",
  };
  return (
    <div
      ref={trackRef}
      onPointerDown={onTrackDown}
      style={{ position: "relative", height: 20, marginTop: 10, marginBottom: 4, cursor: "pointer", touchAction: "none" }}
    >
      <div style={{ position: "absolute", top: "50%", marginTop: -3, left: 0, right: 0, height: 6, borderRadius: 3, background: "#e2e8f0" }} />
      <div
        style={{
          position: "absolute",
          top: "50%",
          marginTop: -3,
          left: `${pct(start)}%`,
          width: `${pct(end) - pct(start)}%`,
          height: 6,
          borderRadius: 3,
          background: "#2563eb",
        }}
      />
      <div onPointerDown={onHandleDown("start")} style={{ ...thumb, left: `${pct(start)}%` }} />
      <div onPointerDown={onHandleDown("end")} style={{ ...thumb, left: `${pct(end)}%` }} />
    </div>
  );
}

/** 时长剪切的可视化预览：拖滑块看起止两帧，所见即所得 */
function TrimPreview({
  path,
  start,
  end,
  onChange,
}: {
  path: string;
  start: number;
  end: number;
  onChange: (key: "start" | "end", v: number) => void;
}) {
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [imgs, setImgs] = useState<{ s?: string; e?: string }>({});
  const [err, setErr] = useState<string>("");

  useEffect(() => {
    setInfo(null);
    setImgs({});
    setErr("");
    if (!path) return;
    let dead = false;
    invoke<MediaInfo>("probe_media", { path })
      .then((i) => !dead && setInfo(i))
      .catch(() => !dead && setErr("无法读取该文件信息"));
    return () => {
      dead = true;
    };
  }, [path]);

  // 抽帧有开销，节流 350ms；起止各一张
  useEffect(() => {
    if (!path) return;
    let dead = false;
    const t = setTimeout(async () => {
      try {
        const s = await invoke<string>("extract_frame", { path, timeSec: start, width: 240 });
        if (!dead) setImgs((v) => ({ ...v, s }));
      } catch {
        if (!dead) setImgs((v) => ({ ...v, s: undefined }));
      }
    }, 350);
    return () => {
      dead = true;
      clearTimeout(t);
    };
  }, [path, start]);

  const endEff = end > start ? end : info?.duration ?? 0;
  useEffect(() => {
    if (!path || !endEff) return;
    let dead = false;
    const t = setTimeout(async () => {
      try {
        // 结尾那一帧常常取不到，往前退 0.05s
        const e = await invoke<string>("extract_frame", { path, timeSec: Math.max(0, endEff - 0.05), width: 240 });
        if (!dead) setImgs((v) => ({ ...v, e }));
      } catch {
        if (!dead) setImgs((v) => ({ ...v, e: undefined }));
      }
    }, 350);
    return () => {
      dead = true;
      clearTimeout(t);
    };
  }, [path, endEff]);

  if (!path) {
    return (
      <div style={hintBox}>
        上游还没有文件源。先给「文件输入」选好文件，这里就会出现起止画面预览。
      </div>
    );
  }
  const dur = info?.duration ?? 0;
  const clip = Math.max(0, (end > start ? end : dur) - start);

  return (
    <div style={{ marginBottom: 14 }}>
      <SectionTitle color="#f59e0b" text="预览" />
      {err && <div style={{ ...hintBox, color: "#b91c1c", borderColor: "#fecaca", background: "#fef2f2" }}>{err}</div>}
      <div style={{ display: "flex", gap: 6 }}>
        {(["s", "e"] as const).map((k) => (
          <div key={k} style={{ flex: 1 }}>
            <div style={{ fontSize: 10, color: "#64748b", marginBottom: 3 }}>
              {k === "s" ? `起 ${fmtTime(start)}` : `止 ${fmtTime(endEff)}`}
            </div>
            <div
              style={{
                width: "100%",
                aspectRatio: "16 / 9",
                background: "#0f172a",
                borderRadius: 5,
                overflow: "hidden",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {imgs[k] ? (
                <img src={imgs[k]} alt="" style={{ width: "100%", height: "100%", objectFit: "contain" }} />
              ) : (
                <span style={{ color: "#475569", fontSize: 10 }}>取帧中…</span>
              )}
            </div>
          </div>
        ))}
      </div>

      {dur > 0 && (
        <div style={{ marginTop: 8 }}>
          <DualRangeSlider
            min={0}
            max={dur}
            step={0.1}
            start={start}
            end={endEff}
            onChange={(s, e) => {
              onChange("start", s);
              onChange("end", e);
            }}
          />
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "#64748b" }}>
            <span>总时长 {fmtTime(dur)}</span>
            <span>
              截取 <strong style={{ color: "#0369a1" }}>{fmtTime(clip)}</strong>
            </span>
          </div>
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            <button type="button" style={miniBtn} onClick={() => onChange("end", 0)}>
              到结尾
            </button>
            <button type="button" style={miniBtn} onClick={() => onChange("start", 0)}>
              从头开始
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const hintBox: React.CSSProperties = {
  fontSize: 11,
  color: "#64748b",
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
  borderRadius: 6,
  padding: "8px 10px",
  lineHeight: 1.5,
  marginBottom: 12,
};

const miniBtn: React.CSSProperties = {
  flex: 1,
  fontSize: 11,
  padding: "3px 6px",
  borderRadius: 5,
  border: "1px solid #cbd5e1",
  background: "#fff",
  color: "#475569",
  cursor: "pointer",
};

/** 输出节点的「规则模板」占位符说明：默认收起，点开看全部可用符号与示例 */
function RuleTemplateHelp() {
  const [open, setOpen] = useState(false);
  const items: [string, string][] = [
    ["{source}", "源文件名（不含扩展名）"],
    ["{suffix}", "后缀（来自「后缀」字段，如 -out）"],
    ["{seq}", "自动序号：单文件为「序号起始值」（规则不含则不显示）；多文件时每个 +1，按「序号位数」补零（0=不补）"],
    ["{ext}", "输出扩展名（由容器/扩展名决定）"],
    ["{date}", "日期，如 20260808"],
    ["{time}", "时间，如 143000"],
    ["{datetime}", "日期+时间"],
  ];
  return (
    <div style={{ marginBottom: 14, border: "1px solid #e2e8f0", borderRadius: 6, background: "#f8fafc", overflow: "hidden" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "7px 10px", fontSize: 11, fontWeight: 700, color: "#0369a1", background: "none", border: "none", cursor: "pointer", font: "inherit" }}
      >
        <span>规则模板占位符说明</span>
        <span style={{ color: "#94a3b8" }}>{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div style={{ padding: "0 10px 10px", fontSize: 11, lineHeight: 1.7 }}>
          <div style={{ color: "#64748b", marginBottom: 6 }}>
            在「规则模板」里用占位符拼文件名，例如{" "}
            <code style={{ fontFamily: "monospace", background: "#eef2ff", padding: "0 4px", borderRadius: 3 }}>{"{source}{suffix}{seq}"}</code>
            。{"{seq}"} 是自动序号：单文件时为「序号起始值」（规则里不含 {"{seq}"} 则不显示），多文件迭代/匹配源时每个文件自动 +1。
          </div>
          {items.map(([k, v]) => (
            <div key={k} style={{ display: "flex", gap: 8 }}>
              <code style={{ fontFamily: "monospace", color: "#0f172a", minWidth: 92, fontWeight: 600 }}>{k}</code>
              <span style={{ color: "#475569" }}>{v}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SectionTitle({ color, text }: { color: string; text: string }) {  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontSize: 11,
        fontWeight: 700,
        color,
        marginBottom: 8,
        letterSpacing: 0.5,
      }}
    >
      <span style={{ width: 8, height: 8, borderRadius: 2, background: color }} />
      {text}
    </div>
  );
}

export function Inspector({
  node,
  onChange,
  outputDesc,
  sourcePath,
  cmdPreview,
  nodeFrag,
  onShowFull,
}: {
  node: Node | null;
  onChange: (key: string, value: unknown) => void;
  /** 输出节点的实时产物推断（与编译器同一份判定），非输出节点为 null */
  outputDesc?: OutputDesc | null;
  /** 从选中节点向上游回溯到的第一个文件路径，供预览使用 */
  sourcePath?: string | null;
  /** 选中节点所在链路的 ffmpeg 命令预览（随参数实时更新）；无输出节点时为提示 */
  cmdPreview?: CommandPreview | null;
  /** 选中节点自身贡献的 ffmpeg 片段（仅本节点，不展开整条链路） */
  nodeFrag?: NodeFragment | null;
  /** 点击「查看完整链路命令」时回调，由 App 统一弹窗展示（与顶部「生成命令」共用一处） */
  onShowFull?: (full: CommandPreview | null) => void;
}) {
  if (!node) {
    return (
      <div style={{ padding: 16, color: "#94a3b8", fontSize: 12, fontFamily: "system-ui", lineHeight: 1.7 }}>
        未选择节点。
        <br />
        点击画布中的节点即可编辑参数。
        <div style={{ ...hintBox, marginTop: 14 }}>
          <strong style={{ color: "#475569" }}>小提示</strong>
          <br />· 从系统里把视频文件<strong>直接拖到画布上的「文件输入」节点</strong>，即可设置它的路径
          <br />· 拖到画布空白处，会自动新建一个「文件输入」节点
          <br />· 鼠标移到节点上，右上角出现红色 × 即可删除
        </div>
      </div>
    );
  }
  const d = node.data as OpNodeData;
  const def = getNodeDef(d.nodeType);
  const naming = String((d.params as Record<string, unknown>).naming ?? "manual");

  const GROUP_META: Record<string, { title: string; color: string }> = {
    encode: { title: "编码", color: "#8b5cf6" },
    output: { title: "输出", color: "#0ea5e9" },
  };
  const GROUP_ORDER = ["encode", "output", ""];

  // 输出扩展名分类：逐帧序列只在图片格式时有意义，视频/音频格式直接隐藏该字段
  const VIDEO_EXTS = ["mp4", "mkv", "mov", "avi", "webm", "flv", "wmv", "mpg", "mpeg", "ts", "m4v"];
  const AUDIO_EXTS = ["mp3", "aac", "wav", "flac", "ogg", "m4a", "opus"];
  const resolveOutExt = (data: OpNodeData): string => {
    const params = data.params as Record<string, unknown>;
    const naming = String(params.naming ?? "manual");
    if (naming === "manual") {
      const p = String(params.path ?? "");
      const dot = p.lastIndexOf(".");
      if (dot > 0) return p.slice(dot + 1).toLowerCase();
    }
    // 兼容 legacy「编码与输出(sink.file)」：它不区分命名方式，直接把扩展名存进 ext 字段
    const e = String(params.ext ?? "").trim().toLowerCase();
    if (e) return e;
    return ""; // 源同名 / 规则模板：运行期才确定，按未知处理（仍显示逐帧序列）
  };

  const isHidden = (p: ReturnType<typeof getNodeDef>["params"][number]) => {
    const naming = ((d.params as Record<string, unknown>).naming as string) ?? "manual";
    const vcodec = String((d.params as Record<string, unknown>).vcodec ?? "libx264");
    if (p.key === "stillDur") return outputDesc?.kind !== "still-video";
    // 丢弃画面 / copy 时，画质与编码速度是死旋钮，直接藏掉
    if ((p.key === "crf" || p.key === "preset") && (vcodec === "copy" || vcodec === "none")) return true;
    // GIF 专属配置：仅当容器选了 gif 才显示（output.format 看 container；编码与输出(legacy)看 ext）
    if (p.key === "gifFps" || p.key === "gifWidth") {
      if (d.nodeType === "output.format") return String((d.params as Record<string, unknown>).container ?? "mp4") !== "gif";
      if (d.nodeType === "sink.file") return String((d.params as Record<string, unknown>).ext ?? "") !== "gif";
    }
    // 命名方式决定显示哪些字段（编码与输出 / 输出路径 两个节点共用此逻辑）
    const n = naming;
    if (p.key === "path") return n !== "manual";
    if (p.key === "rule") return n !== "rule"; // 规则模板：仅「按规则模板」时显示
    if (p.key === "seqStart" || p.key === "seqPad") return n !== "rule"; // 序号：仅「按规则模板」时显示（规则里用到 {seq}）
    if (p.key === "suffix" || p.key === "ext") return n === "manual"; // 后缀/扩展名：手动输路径时不需要
    // 逐帧序列（导出每一帧为图片）：只有输出是图片格式才有意义。
    // 解析当前输出扩展名：手动命名取 path 后缀或 ext 参数；源同名/规则模板运行期才确定 → 按未知处理（仍显示）。
    if (p.key === "frameSeq") {
      const ext = resolveOutExt(d);
      if (ext && (VIDEO_EXTS.includes(ext) || AUDIO_EXTS.includes(ext))) return true; // 视频/音频明确隐藏
      return false; // 图片或未知 → 显示
    }
    return false;
  };

  /** 判断某个参数当前是否「空」——用于必填校验 */
  const isEmptyParam = (value: unknown): boolean => {
    if (value === undefined || value === null) return true;
    if (typeof value === "string") return value.trim() === "";
    if (Array.isArray(value)) return value.length === 0;
    return false;
  };

  return (
    <div style={{ padding: 12, fontFamily: "system-ui" }}>
      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 2 }}>{def.title}</div>
      <div style={{ fontSize: 11, color: "#64748b", marginBottom: 12 }}>{def.description}</div>

      {outputDesc && <OutputBanner desc={outputDesc} />}

      {d.nodeType === "filter.trim" && (
        <TrimPreview
          path={sourcePath ?? ""}
          start={Number(d.params.start ?? 0) || 0}
          end={Number(d.params.end ?? 0) || 0}
          onChange={(k, v) => onChange(k, v)}
        />
      )}

      {def.params.length === 0 && <div style={hintBox}>此节点无需额外参数。</div>}

      {GROUP_ORDER.map((g) => {
        const params = def.params.filter((p) => (p.group ?? "") === g && !isHidden(p));
        if (params.length === 0) return null;
        const meta = GROUP_META[g];
        return (
          <div key={g || "misc"} style={{ marginBottom: 14 }}>
            <SectionTitle color={meta ? meta.color : "#475569"} text={meta ? meta.title : "参数"} />
            {params.map((p) => {
              const empty = isEmptyParam(d.params[p.key]);
              const reqMiss = !!p.required && empty;
              return (
                <div key={p.key} style={{ marginBottom: 11 }}>
                  <label style={{ display: "block", fontSize: 11, color: "#475569", marginBottom: 3 }}>
                    {p.label}
                    {p.required && <span style={{ color: "#ef4444", marginLeft: 2 }}>*</span>}
                  </label>
                  {renderInput(p, d.params[p.key], (v) => onChange(p.key, v), reqMiss)}
                  {reqMiss && <div style={{ fontSize: 10, color: "#ef4444", marginTop: 3 }}>此项必填</div>}
                  {!reqMiss && p.hint && <div style={{ fontSize: 10, color: "#94a3b8", marginTop: 3, lineHeight: 1.4 }}>{p.hint}</div>}
                </div>
              );
            })}
          </div>
        );
      })}

      {(d.nodeType === "output.path" || d.nodeType === "sink.file") && naming === "rule" && <RuleTemplateHelp />}

      {nodeFrag && <NodeCommandPreview frag={nodeFrag} full={cmdPreview} onShowFull={onShowFull} />}
    </div>
  );
}

/** 选中节点的命令预览：默认只显示「本节点贡献的片段」，完整链路命令交给 App 统一弹窗 */
function NodeCommandPreview({
  frag,
  full,
  onShowFull,
}: {
  frag: NodeFragment;
  full?: CommandPreview | null;
  onShowFull?: (full: CommandPreview | null) => void;
}) {
  if (frag.error) {
    return (
      <div style={{ marginTop: 14 }}>
        <SectionTitle color="#dc2626" text="本节点的 ffmpeg 片段" />
        <div style={{ ...cmdBox, background: "#fef2f2", color: "#b91c1c", borderColor: "#fecaca" }}>
          <pre style={{ margin: 0, whiteSpace: "pre-wrap", fontFamily: "inherit" }}>⚠ {frag.error}</pre>
        </div>
      </div>
    );
  }

  return (
    <div style={{ marginTop: 14 }}>
      <SectionTitle color="#0f172a" text="本节点的 ffmpeg 片段" />
      {frag.note && <div style={{ fontSize: 10, color: "#64748b", marginBottom: 5, lineHeight: 1.4 }}>{frag.note}</div>}
      <div style={{ position: "relative" }}>
        <div style={cmdBox}>
          <pre style={{ margin: 0, whiteSpace: "pre-wrap", fontFamily: "ui-monospace, monospace", fontSize: 11 }}>{frag.fragment}</pre>
        </div>
        <button
          type="button"
          onClick={() => frag.fragment && navigator.clipboard?.writeText(frag.fragment).catch(() => {})}
          title="复制片段"
          style={copyBtn}
        >
          复制
        </button>
      </div>
      <div style={{ fontSize: 10, color: "#94a3b8", marginTop: 4, lineHeight: 1.4 }}>
        这是「此节点自己贡献」的片段（不是独立可运行命令，仅供理解它往 ffmpeg 里加了什么）
      </div>

      {full && (full.command || full.note || full.error) && (
        <button
          type="button"
          onClick={() => onShowFull?.(full ?? null)}
          style={{
            marginTop: 10,
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontSize: 12,
            fontWeight: 600,
            color: "#fff",
            background: "#2563eb",
            border: "1px solid #2563eb",
            borderRadius: 6,
            padding: "6px 12px",
            cursor: "pointer",
            font: "inherit",
          }}
        >
          查看完整链路命令 ▶
        </button>
      )}
    </div>
  );
}

const cmdBox: React.CSSProperties = {
  background: "#0f172a",
  color: "#e2e8f0",
  borderRadius: 6,
  padding: "8px 10px",
  maxHeight: 210,
  overflow: "auto",
  border: "1px solid #1e293b",
  fontFamily: "ui-monospace, monospace",
};

const copyBtn: React.CSSProperties = {
  position: "absolute",
  top: 6,
  right: 6,
  fontSize: 10,
  padding: "2px 7px",
  borderRadius: 4,
  border: "1px solid #334155",
  background: "#1e293b",
  color: "#cbd5e1",
  cursor: "pointer",
  fontFamily: "system-ui",
};
