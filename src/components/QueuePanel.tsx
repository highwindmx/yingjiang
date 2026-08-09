// 底部队列面板：状态 / 进度 / 并行度 / 批量加入。
import { useState } from "react";
import { fileName, type QueueItem } from "../lib/queue.ts";
import { categoryOf } from "../lib/nodes.ts";

const btn: React.CSSProperties = {
  padding: "5px 12px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#fff",
  fontSize: 12,
  cursor: "pointer",
  fontFamily: "system-ui",
  color: "#334155",
};

function CopyBtn({ text }: { text: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      onClick={() => {
        const done = () => {
          setOk(true);
          setTimeout(() => setOk(false), 1200);
        };
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(() => {});
        } else {
          const ta = document.createElement("textarea");
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          try {
            document.execCommand("copy");
            done();
          } catch {
            /* ignore */
          }
          document.body.removeChild(ta);
        }
      }}
      title="复制内容到剪贴板"
      style={{ border: "1px solid #475569", background: "#1e293b", color: "#e2e8f0", borderRadius: 4, fontSize: 10, padding: "1px 7px", cursor: "pointer", flexShrink: 0 }}
    >
      {ok ? "已复制" : "复制"}
    </button>
  );
}

function QueueRow({ it, onRemove }: { it: QueueItem; onRemove: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [errOpen, setErrOpen] = useState(false);
  // copy / 换封装模式不回传 time= 进度，进度会一直停在 0；这里给出"运行中"提示而非让人以为卡死
  const isCopy = !!it.cmd && (it.cmd.includes(" -c copy") || it.cmd.includes("-c:v copy"));
  const runningIdle = it.status === "running" && it.progress === 0;
  const stColor =
    it.status === "done" ? "#16a34a" : it.status === "error" ? "#ef4444" : it.status === "running" ? "#7c3aed" : it.status === "skipped" ? "#0891b2" : "#94a3b8";
  return (
    <div style={{ padding: "5px 12px", borderBottom: "1px solid #f1f5f9", fontSize: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ width: 34, color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
          {it.index}/{it.total}
        </span>
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={it.outPath || ""}>
          {fileName(
            (Object.values(it.sourceMap)[0] ?? (it.graph.nodes.find((n) => categoryOf(n.type) === "source")?.params.path as string)) || ""
          )}
          {it.outPath && <span style={{ color: "#94a3b8" }}> → {fileName(it.outPath)}</span>}
        </span>
        <span style={{ width: 44, color: stColor, fontWeight: 600 }}>
          {it.status === "waiting" ? "等待" : it.status === "running" ? "运行" : it.status === "done" ? "完成" : it.status === "skipped" ? "跳过" : "失败"}
        </span>
        <div style={{ width: 90, height: 6, background: "#e2e8f0", borderRadius: 3, overflow: "hidden" }}>
          {runningIdle && isCopy ? (
            <div style={{ width: "100%", height: "100%", background: "repeating-linear-gradient(45deg,#a78bfa,#a78bfa 6px,#c4b5fd 6px,#c4b5fd 12px)", animation: "yingj-pulse 1s linear infinite" }} />
          ) : runningIdle ? (
            <div style={{ width: "100%", height: "100%", background: "#7c3aed", opacity: 0.5, animation: "yingj-pulse 1s ease-in-out infinite" }} />
          ) : (
            <div style={{ width: `${it.progress}%`, height: "100%", background: "#22c55e", transition: "width 0.2s" }} />
          )}
        </div>
        {it.status === "error" && it.msg && (
          <button
            onClick={() => setErrOpen((v) => !v)}
            title="点击查看/隐藏错误详情"
            style={{ width: 20, color: "#ef4444", cursor: "pointer", fontWeight: 700, background: "none", border: "none" }}
          >
            {errOpen ? "▾" : "!"}
          </button>
        )}
        <button onClick={() => onRemove(it.id)} style={{ color: "#94a3b8", background: "none", border: "none", cursor: "pointer" }}>
          ✕
        </button>
      </div>
      {(it.cmd || it.log || it.stderr) && (
        <div>
          <button
            onClick={() => setOpen((v) => !v)}
            style={{ border: "none", background: "none", color: "#2563eb", cursor: "pointer", fontSize: 10, padding: "2px 0" }}
          >
            {open ? "▾ 隐藏 ffmpeg 命令 / 输出" : "▸ 查看 ffmpeg 命令 / 输出"}
          </button>
          {open && (
            <div>
              {it.cmd && (
                <pre
                  style={{
                    margin: "2px 0 4px",
                    fontSize: 10,
                    fontFamily: "monospace",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                    background: "#0f172a",
                    color: "#e2e8f0",
                    padding: 6,
                    borderRadius: 5,
                    maxHeight: 120,
                    overflow: "auto",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 2 }}>
                    <span style={{ color: "#94a3b8" }}># 命令</span>
                    <CopyBtn text={it.cmd} />
                  </div>
                  {it.cmd}
                </pre>
              )}
              <pre
                style={{
                  margin: "2px 0 4px",
                  fontSize: 10,
                  fontFamily: "monospace",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-all",
                  background: "#0b1220",
                  color: it.status === "running" ? "#86efac" : "#cbd5e1",
                  padding: 6,
                  borderRadius: 5,
                  maxHeight: 160,
                  overflow: "auto",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 2 }}>
                  <span style={{ color: "#94a3b8" }}>{it.status === "running" ? "● 实时输出" : "# 输出"}</span>
                  <CopyBtn text={(it.log && it.log.length ? it.log.join("\n") : it.stderr) || "（暂无输出）"} />
                </div>
                {(it.log && it.log.length ? it.log.join("\n") : it.stderr) || "（暂无输出）"}
              </pre>
            </div>
          )}
        </div>
      )}
      {it.status === "error" && errOpen && it.msg && (
        <pre
          style={{
            margin: "2px 0 4px",
            fontSize: 10,
            fontFamily: "monospace",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
            background: "#2a0f12",
            color: "#fecaca",
            padding: 6,
            borderRadius: 5,
            maxHeight: 140,
            overflow: "auto",
          }}
        >
          {it.msg}
        </pre>
      )}
    </div>
  );
}

export function QueuePanel({
  queue,
  paused,
  parallel,
  onParallel,
  onPause,
  onResume,
  onRemoveFinished,
  onClearAll,
  onRemove,
  onClose,
}: {
  queue: QueueItem[];
  paused: boolean;
  parallel: number;
  onParallel: (n: number) => void;
  onPause: () => void;
  onResume: () => void;
  onRemoveFinished: () => void;
  onClearAll: () => void;
  onRemove: (id: string) => void;
  onClose: () => void;
}) {
  const hasActive = queue.some((it) => it.status === "running" || it.status === "waiting");
  const hasWaiting = queue.some((it) => it.status === "waiting");

  return (
    <div style={{ borderTop: "1px solid #e2e8f0", background: "#f8fafc", maxHeight: "66vh", display: "flex", flexDirection: "column" }}>
      <style>{`@keyframes yingj-pulse{0%{opacity:.35}50%{opacity:.8}100%{opacity:.35}}`}</style>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 12px", borderBottom: "1px solid #e2e8f0", flexWrap: "wrap" }}>
        <strong style={{ fontSize: 12 }}>队列 ({queue.length})</strong>
        {!paused ? (
          <button
            onClick={onPause}
            disabled={!hasActive}
            style={{ ...btn, background: hasActive ? "#f59e0b" : "#cbd5e1", color: "#fff", borderColor: hasActive ? "#f59e0b" : "#cbd5e1" }}
          >
            ⏸ 暂停所有
          </button>
        ) : (
          <button
            onClick={onResume}
            disabled={!hasWaiting}
            style={{ ...btn, background: hasWaiting ? "#7c3aed" : "#cbd5e1", color: "#fff", borderColor: hasWaiting ? "#7c3aed" : "#cbd5e1" }}
          >
            ▶ 继续所有
          </button>
        )}
        <label style={{ fontSize: 11, color: "#64748b", display: "flex", alignItems: "center", gap: 4 }}>
          并行
          <input
            type="number"
            min={1}
            max={20}
            value={parallel}
            onChange={(e) => {
              const v = Number(e.target.value);
              onParallel(Number.isNaN(v) ? 1 : Math.min(20, Math.max(1, Math.trunc(v))));
            }}
            style={{ ...btn, padding: "2px 4px", width: 56, textAlign: "center" }}
          />
        </label>
        <button onClick={onRemoveFinished} style={btn}>
          移除已完成
        </button>
        <button onClick={onClearAll} style={btn}>
          清空全部
        </button>
        <button onClick={onClose} style={{ ...btn, marginLeft: "auto" }}>
          ✕
        </button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        {queue.length === 0 ? (
          <div style={{ padding: 12, color: "#94a3b8", fontSize: 12 }}>
            队列为空。点「加入队列」把当前编辑的图送去执行；多文件批处理用左侧「匹配源 / 迭代源」节点。
          </div>
        ) : (
          queue.map((it) => <QueueRow key={it.id} it={it} onRemove={onRemove} />)
        )}
      </div>
    </div>
  );
}
