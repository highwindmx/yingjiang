import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  addEdge,
  useNodesState,
  useEdgesState,
  type Connection,
  type Edge as RFEdge,
  type Node,
  type IsValidConnection,
  type ReactFlowInstance,
  type NodeChange,
  type EdgeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { FlowNode } from "./components/FlowNode.tsx";
import { NodePalette } from "./components/NodePalette.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { QueuePanel } from "./components/QueuePanel.tsx";
import { PresetPanel } from "./components/PresetPanel.tsx";
import { CustomNodeEditor } from "./components/CustomNodeEditor.tsx";
import { applyCustomNodes, loadCustomNodes } from "./lib/customNodes.ts";
import { makeNode, toGraph, fromGraph, parsePortName, type OpNodeData } from "./lib/graphBridge.ts";
import { type Graph, newId, connectedComponents, expandIterators } from "./lib/graph.ts";
import { compileGraph, jobToArgs, describeOutput, traceSourcePath, previewCommandForNode, nodeFragment } from "./lib/compile.ts";
import { categoryOf, getNodeDef, NODE_DEFS } from "./lib/nodes.ts";
import { injectIndex, type QueueItem } from "./lib/queue.ts";
import { NodeActionsContext } from "./lib/nodeActions.ts";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

const nodeTypes = { op: FlowNode };

/** 启动时探测 ffmpeg 可用性（Rust check_ffmpeg 命令返回） */
type FfmpegStatus = { available: boolean; version: string };
/** 程序根目录下的 ffmpeg_bin（resource_dir()/ffmpeg_bin）及其内是否已就位 ffmpeg.exe */
type FfmpegRoot = { path: string; exists: boolean };
/** 用户设置：自定义 ffmpeg 目录（null = 走默认查找） */
type AppSettings = { ffmpeg_dir: string | null };

/** 硬件编码器要插进「视频编码」列表，先把出厂选项存一份基线，避免重复注入。
 *  legacy「编码与输出」和拆分式「编码设置」两个节点都有 vcodec / hwaccel，需要同样注入。 */
const HW_TARGETS = ["sink.file", "filter.encode"] as const;
const BASE_VCODEC: Record<string, { value: string; label: string }[]> = Object.fromEntries(
  HW_TARGETS.map((t) => [t, [...(NODE_DEFS[t].params.find((p) => p.key === "vcodec")!.options ?? [])]])
);

const tbBtn: React.CSSProperties = {
  padding: "5px 12px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#fff",
  fontSize: 12,
  cursor: "pointer",
  fontFamily: "system-ui",
  color: "#334155",
};

function initialGraph(): { nodes: Node[]; edges: RFEdge[] } {
  const src = makeNode("source.file", { x: 40, y: 150 });
  const sc = makeNode("filter.scale", { x: 330, y: 150 });
  const snk = makeNode("sink.file", { x: 630, y: 150 });
  const link = (id: string, a: Node, b: Node): RFEdge => ({
    id,
    source: a.id,
    sourceHandle: "out__media",
    target: b.id,
    targetHandle: "in__media",
  });
  return { nodes: [src, sc, snk], edges: [link("e1", src, sc), link("e2", sc, snk)] };
}

export default function App() {
  const init = useMemo(initialGraph, []);
  const [nodes, setNodes, onNodesChange] = useNodesState(init.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(init.edges);
  // ── 撤销/重做历史（节点编辑）───────────────────────────────────────────
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const pastRef = useRef<{ nodes: Node[]; edges: RFEdge[] }[]>([]);
  const futureRef = useRef<{ nodes: Node[]; edges: RFEdge[] }[]>([]);
  const draggingRef = useRef(false);
  const MAX_HISTORY = 100;
  /** 复制粘贴剪贴板：选中节点的深拷贝 + 选中节点间的边（带原始 id，粘贴时重新映射） */
  const clipboard = useRef<{ nodes: Node[]; edges: RFEdge[] } | null>(null);

  const cloneSnapshot = () => ({
    nodes: nodesRef.current.map((n) => ({ ...n, data: { ...(n.data as OpNodeData), params: { ...(n.data as OpNodeData).params } } })),
    edges: edgesRef.current.map((e) => ({ ...e })),
  });
  const takeSnapshot = useCallback(() => {
    pastRef.current.push(cloneSnapshot());
    if (pastRef.current.length > MAX_HISTORY) pastRef.current.shift();
    futureRef.current = [];
  }, []);
  const undo = useCallback(() => {
    const prev = pastRef.current.pop();
    if (!prev) return;
    futureRef.current.push(cloneSnapshot());
    setNodes(prev.nodes);
    setEdges(prev.edges);
    setSelectedId(null);
  }, [setNodes, setEdges]);
  const redo = useCallback(() => {
    const next = futureRef.current.pop();
    if (!next) return;
    pastRef.current.push(cloneSnapshot());
    setNodes(next.nodes);
    setEdges(next.edges);
    setSelectedId(null);
  }, [setNodes, setEdges]);

  // 包裹 React Flow 原生变更：仅在「有意义的编辑」发生时打快照（拖拽起点 / 增删 / 连线），
  // 跳过纯选择(select)与尺寸(dimension)变化，避免污染历史。
  const onNodesChangeWrapped = useCallback(
    (changes: NodeChange[]) => {
      let snap = false;
      for (const c of changes) {
        if (c.type === "position") {
          if (c.dragging === true && !draggingRef.current) {
            draggingRef.current = true;
            snap = true;
          } else if (c.dragging === false) {
            draggingRef.current = false;
          }
        } else if (c.type === "remove" || c.type === "add" || c.type === "replace") {
          snap = true;
        }
      }
      if (snap) takeSnapshot();
      onNodesChange(changes);
    },
    [onNodesChange, takeSnapshot]
  );
  const onEdgesChangeWrapped = useCallback(
    (changes: EdgeChange[]) => {
      const snap = changes.some((c) => c.type === "remove" || c.type === "add" || c.type === "replace");
      if (snap) takeSnapshot();
      onEdgesChange(changes);
    },
    [onEdgesChange, takeSnapshot]
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** 命令预览弹窗：由属性栏「查看完整链路命令」按钮触发，展示选中节点所在链路的完整 ffmpeg 命令 */
  const [cmdModal, setCmdModal] = useState<{ title: string; text: string } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(true);
  const [toast, setToast] = useState<string>("");
  const [confirm, setConfirm] = useState<{
    title: string;
    message: string;
    onYes: () => void;
    yesLabel?: string;
    onNo?: () => void;
    renameDefault?: string;
    onRename?: (newPath: string) => void;
  } | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const [presetOpen, setPresetOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [osDragging, setOsDragging] = useState(false);
  const dragType = useRef<string | null>(null);
  /** 连线右键菜单：右键连线只弹出菜单，点「删除连线」才真正删（不直接删） */
  const [edgeMenu, setEdgeMenu] = useState<{ x: number; y: number; edgeId: string } | null>(null);
  const rfRef = useRef<ReactFlowInstance | null>(null);
  const [, forceRender] = useReducer((x) => x + 1, 0);
  // ffmpeg 可用性探测（被动检测 → 主动提示）：启动即查一次，缺二进制一眼可见
  const [ffmpeg, setFfmpeg] = useState<FfmpegStatus | null>(null);
  const [ffmpegRoot, setFfmpegRoot] = useState<FfmpegRoot | null>(null);
  const [ffmpegOpen, setFfmpegOpen] = useState(false);
  const [ffmpegCustom, setFfmpegCustom] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    invoke<FfmpegStatus>("check_ffmpeg")
      .then((s) => alive && setFfmpeg(s))
      .catch(() => alive && setFfmpeg({ available: false, version: "检测命令不可用" }));
    invoke<FfmpegRoot>("ffmpeg_root_bin_dir")
      .then((p) => alive && setFfmpegRoot(p))
      .catch(() => alive && setFfmpegRoot(null));
    invoke<AppSettings>("get_settings")
      .then((s) => alive && setFfmpegCustom(s.ffmpeg_dir))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // 禁用主界面网页默认右键菜单（HTML 网页菜单 + WebView2 原生菜单均被拦截）。
  // 不影响自定义右键功能（如连线右键菜单 onEdgeContextMenu 自带 preventDefault 并自渲染）。
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, []);

  const flash = useCallback((m: string) => {
    setToast(m);
    window.setTimeout(() => setToast((cur) => (cur === m ? "" : cur)), 3200);
  }, []);

  // Ctrl+S：把当前画布另存为 .yjgraph（原生保存对话框）
  const saveCanvas = useCallback(async () => {
    try {
      const g = toGraph(nodesRef.current, edgesRef.current);
      const path = await invoke<string | null>("save_graph_file", {
        content: JSON.stringify(g, null, 2),
        defaultName: "未命名.yjgraph",
      });
      if (path) flash(`已保存画布到 ${path}`);
    } catch (e) {
      flash(`保存失败：${String(e)}`);
    }
  }, [flash]);

  // ── 复制 / 粘贴 / 复制选中（Ctrl+C / Ctrl+V / Ctrl+D）────────────────
  const copySelection = useCallback(() => {
    const sel = nodesRef.current.filter((n) => n.selected);
    if (!sel.length) return;
    const ids = new Set(sel.map((n) => n.id));
    const selEdges = edgesRef.current.filter((e) => ids.has(e.source) && ids.has(e.target));
    clipboard.current = {
      nodes: sel.map((n) => ({
        ...n,
        data: { ...(n.data as OpNodeData), params: { ...(n.data as OpNodeData).params } },
      })),
      edges: selEdges.map((e) => ({ ...e })),
    };
    flash(`已复制 ${sel.length} 个节点`);
  }, [flash]);

  const pasteSelection = useCallback(() => {
    const clip = clipboard.current;
    if (!clip || !clip.nodes.length) return;
    takeSnapshot();
    const offset = 48;
    const idMap = new Map<string, string>();
    clip.nodes.forEach((n) => idMap.set(n.id, `n_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`));
    const newNodes: Node[] = clip.nodes.map((n) => {
      const nn = {
        ...n,
        data: { ...(n.data as OpNodeData), params: { ...(n.data as OpNodeData).params } },
      } as Node;
      nn.id = idMap.get(n.id)!;
      nn.position = { x: n.position.x + offset, y: n.position.y + offset };
      nn.selected = true;
      return nn;
    });
    const newEdges: RFEdge[] = clip.edges.map((e) => ({
      ...e,
      id: `e_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      source: idMap.get(e.source)!,
      target: idMap.get(e.target)!,
      selected: false,
    }));
    setNodes((nds) => [...nds.map((n) => ({ ...n, selected: false })), ...newNodes]);
    setEdges((eds) => [...eds, ...newEdges]);
    flash(`已粘贴 ${newNodes.length} 个节点`);
  }, [takeSnapshot, setNodes, setEdges, flash]);

  const duplicateSelection = useCallback(() => {
    copySelection();
    pasteSelection();
  }, [copySelection, pasteSelection]);

  const fitView = useCallback(() => {
    rfRef.current?.fitView({ padding: 0.2, duration: 200 });
  }, []);

  // Ctrl/Cmd+A：全选节点图（不再触发浏览器整页全选）。焦点在输入框时放行，保留文本选中。
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
        e.preventDefault();
        setNodes((nds) => nds.map((n) => ({ ...n, selected: true })));
        setEdges((eds) => eds.map((e2) => ({ ...e2, selected: true })));
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [setNodes, setEdges]);

  // 快捷键：Ctrl+S 存画布；Ctrl+Z/Y 撤销恢复；Ctrl+C/V 复制粘贴；Ctrl+D 复制选中；Ctrl+0 或 F 适配视图
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
      // 无修饰键：F = 适配视图（输入框内放行，保留原生行为）
      if (!(e.ctrlKey || e.metaKey)) {
        if (e.key.toLowerCase() === "f" && !typing) {
          e.preventDefault();
          fitView();
        }
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "s") {
        e.preventDefault();
        saveCanvas();
        return;
      }
      if (typing) return; // 输入框内放行原生文本复制/粘贴等
      if (k === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (k === "y" || (k === "z" && e.shiftKey)) {
        e.preventDefault();
        redo();
      } else if (k === "c") {
        e.preventDefault();
        copySelection();
      } else if (k === "v") {
        e.preventDefault();
        pasteSelection();
      } else if (k === "d") {
        e.preventDefault();
        duplicateSelection();
      } else if (k === "0") {
        e.preventDefault();
        fitView();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [saveCanvas, undo, redo, copySelection, pasteSelection, duplicateSelection, fitView]);

  // 自定义 ffmpeg 目录：浏览并写入设置，随后重检可用性
  const pickFfmpegDir = () => {
    invoke<string | null>("pick_folder")
      .then((p) => {
        if (!p) return;
        invoke("set_ffmpeg_dir", { path: p })
          .then(() => {
            setFfmpegCustom(p);
            invoke<FfmpegStatus>("check_ffmpeg").then(setFfmpeg).catch(() => {});
          })
          .catch((e) => setToast(typeof e === "string" ? e : "设置失败"));
      })
      .catch(() => {});
  };
  const clearFfmpegDir = () => {
    invoke("set_ffmpeg_dir", { path: null })
      .then(() => {
        setFfmpegCustom(null);
        invoke<FfmpegStatus>("check_ffmpeg").then(setFfmpeg).catch(() => {});
      })
      .catch((e) => setToast(typeof e === "string" ? e : "清除失败"));
  };

  // 队列
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [paused, setPaused] = useState(false);
  const [parallel, setParallel] = useState(2);
  const queueRef = useRef<QueueItem[]>(queue);
  queueRef.current = queue;
  /** 已经发车但状态还没回写的项，防止调度器在同一个 tick 里重复启动 */
  const inflight = useRef<Set<string>>(new Set());

  const onConnect = useCallback(
    (c: Connection) => {
      takeSnapshot();
      setEdges((eds) => addEdge(c, eds));
    },
    [setEdges, takeSnapshot]
  );

  // 端口只剩 media 一种类型，校验只需管：不自连、不重复、单入口不能接多条
  const isValidConnection = useCallback<IsValidConnection>(
    (c) => {
      if (!c.source || !c.target || c.source === c.target) return false;
      const already = edges.some(
        (e) => e.source === c.source && e.sourceHandle === c.sourceHandle && e.target === c.target && e.targetHandle === c.targetHandle
      );
      if (already) return false;
      // 防环：若 target 已能经现有边回流到 source，新增连线会成环（破坏 DAG），拒绝
      const reach = [c.target];
      const seenR = new Set([c.target]);
      while (reach.length) {
        const cur = reach.pop()!;
        if (cur === c.source) return false;
        for (const e of edges) {
          if (e.source === cur && !seenR.has(e.target)) {
            seenR.add(e.target);
            reach.push(e.target);
          }
        }
      }
      const tgt = nodes.find((n) => n.id === c.target);
      if (!tgt) return false;
      const def = getNodeDef((tgt.data as OpNodeData).nodeType);
      const port = def.inputs.find((p) => p.id === parsePortName(c.targetHandle));
      if (port?.multi) return true;
      return !edges.some((e) => e.target === c.target && e.targetHandle === c.targetHandle);
    },
    [edges, nodes]
  );

  const addAtCenter = useCallback(
    (type: string) => {
      takeSnapshot();
      setNodes((nds) => [...nds, makeNode(type, { x: 180 + nds.length * 24, y: 80 + nds.length * 24 })]);
    },
    [setNodes, takeSnapshot]
  );

  // ── 预设 / 图的导入导出（UI 都收在 PresetPanel 里）─────────────────────
  const applyGraph = useCallback(
    (graph: Graph, label: string, mode: "replace" | "add" = "replace") => {
      const doApply = () => {
        takeSnapshot();
        const { nodes: ns, edges: es } = fromGraph(graph);
        if (mode === "add") {
          // 追加模式：新 id + 偏移避免与现有节点/连线重叠
          const rnd = Math.random().toString(36).slice(2, 8);
          const idMap = new Map<string, string>();
          const newNodes = ns.map((n) => {
            const nid = `${n.id}_${rnd}`;
            idMap.set(n.id, nid);
            return { ...n, id: nid, position: { x: (n.position?.x ?? 0) + 90, y: (n.position?.y ?? 0) + 90 } };
          });
          const newEdges = es.map((e) => ({
            ...e,
            id: `${e.id}_${rnd}`,
            source: idMap.get(e.source) ?? e.source,
            target: idMap.get(e.target) ?? e.target,
          }));
          setNodes((cur) => [...cur, ...newNodes]);
          setEdges((cur) => [...cur, ...newEdges]);
          flash(`已追加「${label}」到画布`);
          return;
        }
        setNodes(ns);
        setEdges(es);
        setSelectedId(null);
        window.setTimeout(() => rfRef.current?.fitView({ padding: 0.2, duration: 250 }), 60);
        flash(`已载入「${label}」`);
      };
      if (mode === "replace" && nodes.length > 0) {
        setConfirm({
          title: "载入预设",
          message: `载入「${label}」会清空当前画布上的 ${nodes.length} 个节点，继续吗？`,
          onYes: doApply,
        });
        return;
      }
      doApply();
    },
    [nodes.length, setNodes, setEdges, flash, takeSnapshot]
  );

  // ── 参数编辑 ──────────────────────────────────────────────────────────
  const setNodeParam = useCallback(
    (nodeId: string, key: string, value: unknown) => {
      takeSnapshot();
      setNodes((nds) =>
        nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, params: { ...(n.data as OpNodeData).params, [key]: value } } } : n))
      );
    },
    [setNodes, takeSnapshot]
  );
  const updateParam = useCallback(
    (key: string, value: unknown) => {
      if (selectedId) setNodeParam(selectedId, key, value);
    },
    [selectedId, setNodeParam]
  );

  const addSourceWithPath = useCallback(
    (path: string, pos?: { x: number; y: number }) => {
      takeSnapshot();
      setNodes((nds) => {
        const node = makeNode("source.file", pos ?? { x: 60 + nds.length * 10, y: 60 + nds.length * 10 });
        node.data = { ...node.data, params: { ...(node.data as OpNodeData).params, path } };
        return [...nds, node];
      });
    },
    [setNodes, takeSnapshot]
  );

  const deleteNode = useCallback(
    (id: string) => {
      takeSnapshot();
      setNodes((nds) => nds.filter((n) => n.id !== id));
      setEdges((eds) => eds.filter((e) => e.source !== id && e.target !== id));
      setSelectedId((cur) => (cur === id ? null : cur));
    },
    [setNodes, setEdges, takeSnapshot]
  );
  const nodeActions = useMemo(() => ({ onDelete: deleteNode }), [deleteNode]);

  /** 某个自定义节点类型被删掉后，画布上残留的实例也要清掉，否则渲染时找不到定义会炸 */
  const removeNodesOfType = useCallback(
    (type: string) => {
      const gone = new Set(nodes.filter((n) => (n.data as OpNodeData).nodeType === type).map((n) => n.id));
      if (!gone.size) return;
      takeSnapshot();
      setNodes((nds) => nds.filter((n) => !gone.has(n.id)));
      setEdges((eds) => eds.filter((e) => !gone.has(e.source) && !gone.has(e.target)));
      setSelectedId((cur) => (cur && gone.has(cur) ? null : cur));
    },
    [nodes, setNodes, setEdges]
  );

  // ── 后端事件 ──────────────────────────────────────────────────────────
  useEffect(() => {
    const un: Promise<UnlistenFn[]> = Promise.all([
      listen<{ job_id: string; time_sec: number; total_sec: number | null }>("pipeline-progress", (e) => {
        const { job_id, time_sec, total_sec } = e.payload;
        setQueue((q) =>
          q.map((it) => (it.jobId === job_id ? { ...it, progress: total_sec ? Math.min(100, (time_sec / total_sec) * 100) : it.progress } : it))
        );
      }),
      // 实时日志：每行 ffmpeg 输出都追加到对应队列项，方便直接看运行状态
      listen<{ job_id: string; line: string }>("pipeline-log", (e) => {
        const { job_id, line } = e.payload;
        if (!line.trim()) return;
        setQueue((q) =>
          q.map((it) => (it.jobId === job_id ? { ...it, log: [...(it.log ?? []), line].slice(-300) } : it))
        );
      }),
    ]);
    return () => {
      un.then((fns) => fns.forEach((f) => f()));
    };
  }, []);

  // ── 拖放文件到画布：自动建节点（原生 tauri://drag-*，前后端 2.11.1 已对齐）──
  // 落点判定要读最新画布 → 走 ref（nodesRef 已在上方声明），监听只在挂载时注册一次（依赖 []）。
  const dropHandlersRef = useRef({ setNodeParam, addSourceWithPath, flash });
  dropHandlersRef.current = { setNodeParam, addSourceWithPath, flash };

  useEffect(() => {
    // StrictMode 下 effect 会跑两遍；listen() 是异步的，若只用 `let cleanup`
    // 赋值，卸载时它可能还是 undefined → 首批监听永久泄漏、拖一次触发两次。
    // 用 cancelled 标志保证「注册完成时若已卸载则立刻解绑」。
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    const createFromDrop = (paths: string[], rawPos: { x: number; y: number } | null) => {
      const { setNodeParam, addSourceWithPath, flash } = dropHandlersRef.current;
      const nodes = nodesRef.current;
      // 防御：部分环境 paths 是 file:// URI，统一剥协议前缀
      const clean = paths
        .map((p) => (p.startsWith("file://") ? decodeURIComponent(p.slice(7)) : p))
        .filter((p) => p && !p.startsWith("file://"));
      if (!clean.length) {
        flash("拖入的内容不是本地文件，已忽略");
        return;
      }
      // tauri 的 position 是物理像素，screenToFlowPosition 需逻辑像素，
      // 高分屏(dpr>1)下必须 /devicePixelRatio，否则节点生成到屏幕外。
      let flow: { x: number; y: number } | null = null;
      if (rawPos && rfRef.current) {
        const dpr = window.devicePixelRatio || 1;
        flow = rfRef.current.screenToFlowPosition({ x: rawPos.x / dpr, y: rawPos.y / dpr });
      }
      if (!flow) {
        clean.forEach((p) => addSourceWithPath(p));
        flash(`已添加 ${clean.length} 个文件输入节点`);
        return;
      }
      const hit = nodes.find((n) => {
        const w = (n.measured?.width ?? n.width ?? 168) as number;
        const h = (n.measured?.height ?? n.height ?? 70) as number;
        return flow!.x >= n.position.x && flow!.x <= n.position.x + w && flow!.y >= n.position.y && flow!.y <= n.position.y + h;
      });
      const hitType = hit ? (hit.data as OpNodeData).nodeType : "";
      // 拖到「匹配源」节点上 → 文件并入它的文件列表（按文件名自动配对）
      if (hitType === "iterator.match") {
        const cur = Array.isArray((hit!.data as OpNodeData).params?.files)
          ? ((hit!.data as OpNodeData).params!.files as unknown[])
          : [];
        setNodeParam(hit!.id, "files", [...cur.map(String), ...clean].filter(Boolean));
        flash(`已把 ${clean.length} 个文件加入「匹配源」节点（按文件名自动配对）`);
        return;
      }
      // 拖到普通源节点上 → 设它的 path
      if (hit && categoryOf(hitType) === "source") {
        setNodeParam(hit.id, "path", clean[0]);
        flash(`已设置「${getNodeDef(hitType).title}」的文件`);
        return;
      }
      // 空白处且画布恰有一个匹配源 → 自动喂给它的文件列表
      const matches = nodes.filter((n) => (n.data as OpNodeData).nodeType === "iterator.match");
      if (matches.length === 1) {
        const m = matches[0];
        const cur = Array.isArray((m.data as OpNodeData).params?.files)
          ? ((m.data as OpNodeData).params!.files as unknown[])
          : [];
        setNodeParam(m.id, "files", [...cur.map(String), ...clean].filter(Boolean));
        flash(`已把 ${clean.length} 个文件加入「匹配源」节点（按文件名自动配对）`);
        return;
      }
      // 否则在落点新建独立文件输入节点
      clean.forEach((p, i) => addSourceWithPath(p, { x: flow!.x + i * 30, y: flow!.y + i * 30 }));
      flash(`已添加 ${clean.length} 个文件输入节点到画布`);
    };

    (async () => {
      const onEnter = await listen("tauri://drag-enter", () => setOsDragging(true));
      const onLeave = await listen("tauri://drag-leave", () => setOsDragging(false));
      const onDrop = await listen<{ paths?: string[]; position?: { x: number; y: number } }>(
        "tauri://drag-drop",
        (e) => {
          setOsDragging(false);
          createFromDrop((e.payload?.paths ?? []) as string[], e.payload?.position ?? null);
        }
      );

      cleanup = () => {
        onEnter();
        onLeave();
        onDrop();
      };
      if (cancelled) cleanup(); // 注册期间已卸载 → 立刻解绑，避免泄漏/重复触发
    })();
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, []);

  // ── 队列执行 ──────────────────────────────────────────────────────────
  const runQueueItem = useCallback(async (item: QueueItem): Promise<void> => {
    const g: Graph = JSON.parse(JSON.stringify(item.graph));
    for (const [sid, path] of Object.entries(item.sourceMap)) {
      const n = g.nodes.find((x) => x.id === sid);
      if (n) n.params.path = path;
    }
    // 迭代源展开出来的源节点没经过画布探测，音轨情况未知；这里补探一次，
    // 否则编译器不会引用 [i:a]，批量转码会静默丢掉声音。
    // 同时把探测到的音频时长写回节点：静止视频（图片+音频）用它精确截断，
    // 规避 mp3/aac 等 lossy 音频编码填充造成的「时长翻倍 + 后半静音」尾巴。
    const srcTypes = new Set(["source.file", "source.audio", "source.image"]);
    for (const n of g.nodes) {
      if (!srcTypes.has(n.type)) continue;
      if (n.params.hasAudio !== undefined && n.params.duration !== undefined) continue;
      const path = String(n.params.path ?? "").trim();
      if (!path) continue;
      try {
        const info = await invoke<{ has_audio: boolean; duration: number }>("probe_media", { path });
        if (n.params.hasAudio === undefined) n.params.hasAudio = info.has_audio === true;
        if (typeof info.duration === "number" && info.duration > 0) n.params.duration = info.duration;
      } catch {
        if (n.params.hasAudio === undefined) n.params.hasAudio = false;
      }
    }
    let job;
    try {
      job = compileGraph(g);
    } catch (e) {
      setQueue((q) => q.map((it) => (it.id === item.id ? { ...it, status: "error", msg: (e as Error).message } : it)));
      return;
    }
    if (item.dupIndex !== undefined) for (const o of job.outputs) o.path = injectIndex(o.path, item.dupIndex);
    const jobId = `q_${Date.now()}_${Math.floor(Math.random() * 1e4)}`;
    const outPath = job.outputs[0]?.path;
    setQueue((q) => q.map((it) => (it.id === item.id ? { ...it, jobId, status: "running", progress: 0, outPath } : it)));

    // 真正去跑 ffmpeg：run_graph 会 await 结束并直接返回成败，确定性无竞态
    const runNow = async () => {
      let raw;
      try {
        raw = await invoke<any>("run_graph", { jobId, job });
      } catch (e) {
        setQueue((q) => q.map((it) => (it.id === item.id ? { ...it, status: "error", msg: String(e) } : it)));
        return;
      }
      const done = raw as { success: boolean; code: number | null; stderr: string };
      const tail = String(done.stderr || "")
        .split("\n")
        .filter((l) => l.trim())
        .slice(-60)
        .join("\n");
      const msg = done.success ? "完成" : `失败 (code ${done.code ?? "?"}):\n${tail}`;
      // 仅当该项仍处于本次运行（未被「暂停」打断成 waiting）才回写状态，避免覆盖暂停态
      const cur = queueRef.current.find((x) => x.id === item.id);
      if (cur && cur.status === "running" && cur.jobId === jobId) {
        setQueue((q) =>
          q.map((it) => (it.id === item.id ? { ...it, status: done.success ? "done" : "error", progress: 100, msg, stderr: done.stderr } : it))
        );
      }
      const tag = item.total > 1 ? `第 ${item.index}/${item.total} 个 ` : "";
      flash(done.success ? `✅ ${tag}任务完成` : `❌ ${tag}任务失败`);
    };

    // 覆盖前确认：任一输出已存在则弹应用内确认框；取消则标记跳过，避免默默覆盖
    const existing: string[] = [];
    for (const o of job.outputs) {
      try {
        if (await invoke<boolean>("file_exists", { path: o.path })) existing.push(o.path);
      } catch {
        /* 探测器不可用时不阻断运行 */
      }
    }
    if (existing.length > 0) {
      // 生成一个不冲突的建议名（主输出用，其余冲突输出按 _2/_3 推导）
      const first = existing[0];
      const ext = first.includes(".") ? first.slice(first.lastIndexOf(".")) : "";
      const base = ext ? first.slice(0, first.lastIndexOf(".")) : first;
      let n = 2;
      let cand = `${base}_${n}${ext}`;
      while (await invoke<boolean>("file_exists", { path: cand }).catch(() => false)) {
        n++;
        cand = `${base}_${n}${ext}`;
      }
      const onRename = (np: string) => {
        const ne = np.includes(".") ? np.slice(np.lastIndexOf(".")) : "";
        const nb = ne ? np.slice(0, np.lastIndexOf(".")) : np;
        job.outputs.forEach((o, i) => {
          if (existing.includes(o.path)) o.path = i === 0 ? np : `${nb}_${i}${ne}`;
        });
        setQueue((q) => q.map((it) => (it.id === item.id ? { ...it, outPath: job.outputs[0]?.path } : it)));
        runNow();
      };
      setRenameInput(cand);
      setConfirm({
        title: "覆盖确认",
        message: `以下输出文件已存在：\n${existing.join("\n")}\n选择「覆盖」会替换原文件，选择「重命名」将另存为新文件，取消则跳过此任务。`,
        yesLabel: "覆盖",
        onYes: runNow,
        onNo: () => setQueue((q) => q.map((it) => (it.id === item.id ? { ...it, status: "skipped", msg: "已跳过：输出文件已存在" } : it))),
        renameDefault: cand,
        onRename,
      });
      return;
    }
    runNow();
  }, [flash]);

  // 调度器：纯 useEffect 驱动。队列一变就重新算槽位，不再依赖 setTimeout 里读到的旧引用
  // （那正是之前"加入队列后一直不执行"的根因）。
  useEffect(() => {
    if (paused) return;
    const activeIds = new Set(queue.filter((it) => it.status === "running").map((it) => it.id));
    for (const id of inflight.current) activeIds.add(id);
    const slots = parallel - activeIds.size;
    if (slots <= 0) return;
    const waiting = queue.filter((it) => it.status === "waiting" && !inflight.current.has(it.id)).slice(0, slots);
    for (const it of waiting) {
      inflight.current.add(it.id);
      void runQueueItem(it).finally(() => inflight.current.delete(it.id));
    }
  }, [queue, parallel, paused, runQueueItem]);

  const pauseAll = useCallback(() => {
    setPaused(true);
    for (const it of queueRef.current) if (it.status === "running" && it.jobId) invoke("cancel_graph", { jobId: it.jobId }).catch(() => {});
    inflight.current.clear();
    setQueue((q) => q.map((it) => (it.status === "running" ? { ...it, status: "waiting", progress: 0, jobId: undefined } : it)));
  }, []);

  const clearAll = useCallback(() => {
    const running = queueRef.current.filter((it) => it.status === "running");
    const doClear = () => {
      for (const it of running) if (it.jobId) invoke("cancel_graph", { jobId: it.jobId }).catch(() => {});
      inflight.current.clear();
      setQueue([]);
    };
    if (running.length > 0) {
      setConfirm({
        title: "清空队列",
        message: `队列中有 ${running.length} 个任务正在运行，清空会立即终止它们（已生成的文件不会被删除）。确定清空全部吗？`,
        yesLabel: "终止并清空",
        onYes: doClear,
      });
    } else {
      setConfirm({
        title: "清空队列",
        message: "确定清空队列里的全部任务（等待 / 完成 / 失败项）吗？",
        yesLabel: "清空",
        onYes: doClear,
      });
    }
  }, []);

  /** 入队前的体检：源必须有文件、图必须能编译 */
  const validate = useCallback((g: Graph): string | null => {
    const srcs = g.nodes.filter((n) => categoryOf(n.type) === "source");
    if (srcs.length === 0) return "当前图没有源节点，无法执行。";
    for (const s of srcs) {
      if (s.type === "iterator.source" || s.type === "iterator.match") {
        const files = Array.isArray(s.params.files) ? (s.params.files as unknown[]) : [];
        if (files.length === 0)
          return `「${getNodeDef(s.type).title}」还没有选择文件——请点该节点，在右侧点「选择多个文件」，并让图片/音频文件名相同（如 cover.png + cover.mp3，才会被配成一组）。`;
        continue;
      }
      const chained = g.edges.some((e) => e.to === s.id);
      if (!chained && !String(s.params.path ?? "").trim()) return `源节点「${getNodeDef(s.type).title}」还没选文件。`;
    }
    try {
      // 迭代源必须先展开再编译，且要逐个连通分量地展开（限制：每个分量只展开第一个迭代源）
      for (const c of connectedComponents(g)) {
        if (!c.nodes.some((n) => categoryOf(n.type) === "output")) continue;
        for (const eg of expandIterators(c)) compileGraph(eg);
      }
    } catch (e) {
      return `这张图现在编译不过：${(e as Error).message}`;
    }
    return null;
  }, []);

  const addToQueue = useCallback(() => {
    const g = toGraph(nodes, edges);
    const bad = validate(g);
    if (bad) {
      setConfirm({ title: "无法加入队列", message: bad, onYes: () => {}, yesLabel: "知道了" });
      return;
    }
    // 按连通分量拆分：每条互不相接的处理线 = 一个独立任务
    const all = connectedComponents(g);
    const comps = all.filter((c) => c.nodes.some((n) => categoryOf(n.type) === "output"));
    if (comps.length === 0) {
      setConfirm({ title: "无法加入队列", message: "当前图没有输出节点，无法执行。", onYes: () => {}, yesLabel: "知道了" });
      return;
    }
    const skipped = all.length - comps.length;
    // 迭代源展开：一个分量里若有迭代源，会按文件数摊成 N 张具体图 → N 个独立任务
    const graphs: Graph[] = [];
    let emptyIter = 0;
    for (const c of comps) {
      const expanded = expandIterators(c);
      if (expanded.length === 0) {
        emptyIter++;
        continue;
      }
      graphs.push(...expanded);
    }
    if (graphs.length === 0) {
      flash("迭代源没有文件，没有可加入队列的任务");
      return;
    }
    const items: QueueItem[] = [];
    const failed: string[] = [];
    const compiled: { basePath: string }[] = [];
    graphs.forEach((c, i) => {
      let job;
      let cmd = "";
      try {
        job = compileGraph(c);
        cmd = jobToArgs(job)
          .map((a) => (a.includes(" ") ? `"${a}"` : a))
          .join(" ");
      } catch (e) {
        failed.push(`第 ${i + 1} 个片段无法编译：${(e as Error).message}`);
        return;
      }
      compiled.push({ basePath: job.outputs[0]?.path ?? "" });
      items.push({ id: newId("q"), graph: c, sourceMap: {}, index: i + 1, total: graphs.length, status: "waiting" as const, progress: 0, cmd });
    });
    // 仅当多个任务输出到【同一路径】时才加序号防覆盖；输出路径天然不同（如匹配源各自带源文件名）则保持原名
    const seen: Record<string, number> = {};
    const dup: Record<string, number> = {};
    for (const o of compiled) dup[o.basePath] = (dup[o.basePath] ?? 0) + 1;
    compiled.forEach((o, i) => {
      if (dup[o.basePath] > 1) {
        seen[o.basePath] = (seen[o.basePath] ?? 0) + 1;
        items[i].dupIndex = seen[o.basePath];
      }
    });
    if (failed.length) flash(failed.join("；"));
    if (items.length === 0) {
      flash("没有可加入的合法任务（全部片段编译失败）");
      return;
    }
    setQueue((q) => [...q, ...items]);
    setQueueOpen(true);
    setPaused(false);
    const notes: string[] = [];
    if (skipped > 0) notes.push(`已跳过 ${skipped} 个没有输出节点的独立片段`);
    if (emptyIter > 0) notes.push(`已跳过 ${emptyIter} 个迭代源没有文件的片段`);
    if (notes.length) flash(notes.join("；"));
  }, [nodes, edges, validate, flash]);

  // 硬件加速：只把**实测跑得通**的编码器/解码器塞进下拉
  useEffect(() => {
    let cancelled = false;
    invoke<{ decoders: string[]; encoders: string[] }>("detect_hwaccel")
      .then((info) => {
        if (cancelled) return;
        const label = (d: string) =>
          d === "cuda" ? "NVIDIA" : d === "d3d11va" || d === "dxva2" ? "DirectX" : d === "qsv" ? "Intel QSV" : d === "videotoolbox" ? "Apple" : d;
        for (const t of HW_TARGETS) {
          const def = NODE_DEFS[t];
          const base = BASE_VCODEC[t] ?? [];
          const vc = def.params.find((p) => p.key === "vcodec");
          const hw = def.params.find((p) => p.key === "hwaccel");
          if (vc) {
            const hwOpts = info.encoders.map((e) => ({ value: e, label: `${e}（硬件加速）` }));
            vc.options = [...base.slice(0, 2), ...hwOpts, ...base.slice(2)];
            vc.hint = hwOpts.length ? `本机实测可用的硬件编码器已加入列表（${hwOpts.length} 个）` : "本机没有实测可用的硬件编码器，只能软编";
          }
          if (hw) {
            hw.options = [{ value: "none", label: "无（软解）" }, ...info.decoders.map((d) => ({ value: d, label: `${d}（${label(d)}）` }))];
            hw.hint = info.decoders.length
              ? "只影响读取解码，和上面的「视频编码」是两件事"
              : "本机没有可用的硬件解码器";
          }
        }
        forceRender();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // 启动加载自定义节点：把磁盘上持久化的定义注入注册表，立刻出现在左侧面板，
  // 也让「载入 .yjgraph」时引用到的自定义节点类型能正确还原（否则 fromGraph 会把它过滤掉）。
  useEffect(() => {
    let cancelled = false;
    loadCustomNodes()
      .then((defs) => {
        if (cancelled) return;
        applyCustomNodes(defs);
        forceRender();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // 文件源探测：拿到真实音轨信息写入 hasAudio，让编译期决定要不要引用 [i:a]。
  // 这样 video-only 文件接「倒放/剪切/变速/淡入淡出」不会因引用不存在的音轨而失败；
  // 视频+音频文件则正常保留音轨。覆盖拖入、手动改路径、以及从 .yjgraph 载入三种来源。
  useEffect(() => {
    let cancelled = false;
    const targets = (nodes as Node<OpNodeData>[]).filter((n) => {
      // 内置文件源 + 自定义「源」节点都要探测：后者靠 path 参数喂 -i，音轨情况同样未知
      const t = (n.data as OpNodeData).nodeType;
      const isSrc =
        t === "source.file" ||
        t === "source.audio" ||
        t === "source.image" ||
        (t.startsWith("custom.") && categoryOf(t) === "source");
      if (!isSrc) return false;
      const p = (n.data as OpNodeData).params as Record<string, unknown>;
      const path = String(p.path ?? "").trim();
      return path !== "" && p._probedPath !== path;
    });
    if (targets.length === 0) return;
    (async () => {
      for (const n of targets) {
        if (cancelled) return;
        const path = String(((n.data as OpNodeData).params as Record<string, unknown>).path);
        try {
          const info = await invoke<{ has_audio: boolean; duration: number }>("probe_media", { path });
          if (cancelled) return;
          setNodeParam(n.id, "hasAudio", info.has_audio === true);
          if (typeof info.duration === "number" && info.duration > 0) setNodeParam(n.id, "duration", info.duration);
        } catch {
          if (cancelled) return;
          setNodeParam(n.id, "hasAudio", false);
        }
        setNodeParam(n.id, "_probedPath", path);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nodes, setNodeParam]);

  // 关窗保护
  //
  // ⚠️ 注册了本监听后，Tauri 后端（manager/window.rs）在收到 CloseRequested 时会
  // 【无条件】调用 api.prevent_close()，把关窗决定权整个交给前端 —— 只要
  // has_js_listener("tauri://close-requested") 为真就拦，不看 handler 内部逻辑。
  // 因此窗口能否关掉完全取决于前端是否走到 destroy()，而 destroy 是受 ACL 管辖的
  // core:window:allow-destroy，必须在 capabilities 里显式放行（core:window:default
  // 只有只读查询权限）。漏放行 = 点 X 毫无反应且无任何报错。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    const forceClose = async () => {
      try {
        await getCurrentWindow().destroy();
      } catch (e) {
        // 走到这里基本只有一种可能：destroy 未被 ACL 放行。绝不能静默，
        // 否则用户只会看到「窗口关不掉」而毫无线索。
        window.alert(
          `关闭窗口失败：${String(e)}\n\n请检查 src-tauri/capabilities/default.json 是否包含 "core:window:allow-destroy"。`
        );
      }
    };
    getCurrentWindow()
      .onCloseRequested(async (event) => {
        if (!queueRef.current.some((it) => it.status === "running")) return;
        event.preventDefault(); // 阻止 api 的自动 destroy，改由确认后手动关
        if (window.confirm("队列中还有正在运行的任务，关闭窗口会终止它们。确定关闭吗？")) {
          for (const it of queueRef.current) if (it.jobId) invoke("cancel_graph", { jobId: it.jobId }).catch(() => {});
          await forceClose();
        }
      })
      .then((fn) => (unlisten = fn))
      .catch((e) => console.error("[关窗保护] 监听注册失败:", e));
    return () => unlisten?.();
  }, []);

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? null;

  const { outputDesc, sourcePath, cmdPreview, nodeFrag } = useMemo(() => {
    if (!selectedNode) return { outputDesc: null, sourcePath: null, cmdPreview: null, nodeFrag: null };
    const g = toGraph(nodes, edges);
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const srcs = g.nodes.filter((n) => categoryOf(n.type) === "source");
    const gn = g.nodes.find((n) => n.id === selectedNode.id);
    const desc = gn && categoryOf(gn.type) === "output" ? describeOutput(gn, g) : null;
    const path = gn ? traceSourcePath(g, byId, gn.id, srcs) : null;
    const preview = gn ? previewCommandForNode(g, gn.id) : null;
    const frag = gn ? nodeFragment(g, gn.id) : null;
    return { outputDesc: desc, sourcePath: path, cmdPreview: preview, nodeFrag: frag };
  }, [selectedNode, nodes, edges]);

  return (
    <NodeActionsContext.Provider value={nodeActions}>
      <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", fontFamily: "system-ui" }}>
        <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
        {paletteOpen ? (
          <NodePalette
            onAdd={addAtCenter}
            onDragStartType={(t: string) => (dragType.current = t)}
            onCollapse={() => setPaletteOpen(false)}
            onCustom={() => setCustomOpen(true)}
          />
        ) : (
          <div style={{ width: 30, borderRight: "1px solid #e2e8f0", display: "flex", flexDirection: "column", alignItems: "center", paddingTop: 10, background: "#fff" }}>
            <button onClick={() => setPaletteOpen(true)} title="展开节点面板" style={{ ...tbBtn, writingMode: "vertical-rl", padding: "8px 4px" }}>
              新增节点 ›
            </button>
          </div>
        )}

        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          <div style={{ height: 46, borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: 10, padding: "0 12px", flexShrink: 0 }}>
            <span style={{ fontSize: 14, color: "#0f172a" }}>节点图编辑器</span>
            {ffmpeg && !ffmpeg.available && (
              <button
                onClick={() => setFfmpegOpen(true)}
                title="点击查看安装指引"
                style={{
                  fontSize: 11,
                  padding: "3px 8px",
                  borderRadius: 5,
                  border: "#fecaca",
                  background: "#fef2f2",
                  color: "#b91c1c",
                  cursor: "pointer",
                  fontFamily: "system-ui",
                }}
              >
                未找到 ffmpeg · 点击查看安装指引
              </button>
            )}
            {ffmpeg && ffmpeg.available && (
              <span
                title={`ffmpeg 已就绪 · ${ffmpeg.version}`}
                style={{
                  fontSize: 11,
                  padding: "3px 8px",
                  borderRadius: 5,
                  border: "1px solid #bbf7d0",
                  background: "#f0fdf4",
                  color: "#15803d",
                  cursor: "default",
                  fontFamily: "system-ui",
                }}
              >
                ffmpeg 已就绪
              </span>
            )}
            {toast && (
              <span style={{ fontSize: 11, color: "#0369a1", background: "#f0f9ff", border: "1px solid #bae6fd", borderRadius: 5, padding: "3px 8px", maxWidth: 340, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={toast}>
                {toast}
              </span>
            )}
            <button
              onClick={addToQueue}
              style={{ ...tbBtn, marginLeft: "auto", background: "#7c3aed", color: "#fff", borderColor: "#7c3aed" }}
            >
              加入队列
            </button>
            <button onClick={() => setQueueOpen((v) => !v)} style={tbBtn}>
              队列 ({queue.length})
            </button>
            <button onClick={() => setPresetOpen((v) => !v)} style={tbBtn}>
              预设
            </button>
            <button
              onClick={() => {
                if (nodes.length && !window.confirm(`确定清空画布上的 ${nodes.length} 个节点吗？`)) return;
                takeSnapshot();
                setNodes([]);
                setEdges([]);
                setSelectedId(null);
              }}
              style={tbBtn}
            >
              清空
            </button>
          </div>

          <div
            style={{ flex: 1, position: "relative", minHeight: 0 }}
            onDrop={(event) => {
              // 仅处理「内部节点库拖拽」(application/yjnode)。OS 文件拖放【绝不】preventDefault，
              // 否则 WebView2 把 drop 认领到页面层，原生 tauri://drag-drop 收不到。
              const type = dragType.current ?? event.dataTransfer.getData("application/yjnode");
              dragType.current = null;
              if (!type) return;
              event.preventDefault();
              const pos = rfRef.current
                ? rfRef.current.screenToFlowPosition({ x: event.clientX, y: event.clientY })
                : { x: event.clientX, y: event.clientY };
              takeSnapshot();
              setNodes((nds) => [...nds, makeNode(type, pos)]);
            }}
            onDragOver={(event) => {
              // 仅节点库拖拽需拦默认行为来建节点；OS 文件不能拦（否则吞掉原生事件）
              const t = event.dataTransfer?.types ? Array.from(event.dataTransfer.types) : [];
              if (t.includes("application/yjnode")) {
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
              }
            }}
          >
            <ReactFlow
              nodes={nodes}
              edges={edges}
              onNodesChange={onNodesChangeWrapped}
              onEdgesChange={onEdgesChangeWrapped}
              onConnect={onConnect}
              isValidConnection={isValidConnection}
              nodeTypes={nodeTypes}
              connectionRadius={40}
              onInit={(inst) => (rfRef.current = inst)}
              onNodeClick={(_, n) => {
                setSelectedId(n.id);
                setEdgeMenu(null);
              }}
              onPaneClick={() => {
                setSelectedId(null);
                setEdgeMenu(null);
              }}
              onEdgeContextMenu={(e, edge) => {
                e.preventDefault();
                setEdgeMenu({ x: e.clientX, y: e.clientY, edgeId: edge.id });
              }}
              deleteKeyCode={["Delete", "Backspace"]}
              fitView
            >
              <Background />
              <Controls />
              <MiniMap pannable zoomable />
            </ReactFlow>

            {edgeMenu && (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                style={{ position: "fixed", top: edgeMenu.y, left: edgeMenu.x, zIndex: 1500, background: "#fff", border: "1px solid #e2e8f0", borderRadius: 6, boxShadow: "0 6px 20px rgba(0,0,0,0.18)", padding: 4, fontFamily: "system-ui" }}
              >
                <button
                  onClick={() => {
                    setEdges((eds) => eds.filter((x) => x.id !== edgeMenu.edgeId));
                    flash("已删除该连接");
                    setEdgeMenu(null);
                  }}
                  style={{ display: "block", width: "100%", textAlign: "left", padding: "6px 14px", fontSize: 12, color: "#b91c1c", background: "none", border: "none", cursor: "pointer", borderRadius: 4, whiteSpace: "nowrap" }}
                >
                  删除连线
                </button>
              </div>
            )}

            {osDragging && (
              <div style={{ position: "absolute", inset: 0, pointerEvents: "none", background: "rgba(37,99,235,0.06)", border: "2px dashed #2563eb", display: "flex", alignItems: "flex-start", justifyContent: "center" }}>
                <div style={{ marginTop: 24, background: "#1e293b", color: "#e2e8f0", fontSize: 12, padding: "8px 14px", borderRadius: 8, lineHeight: 1.6, boxShadow: "0 6px 20px rgba(0,0,0,0.25)" }}>
                  松手放到<strong style={{ color: "#7dd3fc" }}>「文件输入」节点上</strong> = 设置该节点的文件
                  <br />
                  松手放到<strong style={{ color: "#7dd3fc" }}>空白处</strong> = 在落点新建一个文件输入节点
                </div>
              </div>
            )}

            {nodes.length === 0 && (
              <div style={{ position: "absolute", inset: 0, pointerEvents: "none", display: "flex", alignItems: "center", justifyContent: "center", color: "#94a3b8", fontSize: 13, textAlign: "center", lineHeight: 1.9 }}>
                画布是空的
                <br />
                从左侧点一个节点加进来，或用顶部「预设」一键铺好流水线
                <br />
                也可以直接把视频文件拖进这里
              </div>
            )}

          </div>

          {queueOpen && (
            <QueuePanel
              queue={queue}
              paused={paused}
              parallel={parallel}
              onParallel={setParallel}
              onPause={pauseAll}
              onResume={() => setPaused(false)}
              onRemoveFinished={() => setQueue((q) => q.filter((it) => it.status !== "done" && it.status !== "error"))}
              onClearAll={clearAll}
              onRemove={(id) => setQueue((q) => q.filter((x) => x.id !== id))}
              onClose={() => setQueueOpen(false)}
            />
          )}
        </div>

        <div style={{ width: 288, borderLeft: "1px solid #e2e8f0", overflowY: "auto", background: "#fff", flexShrink: 0 }}>
          <Inspector
            node={selectedNode}
            onChange={updateParam}
            outputDesc={outputDesc}
            sourcePath={sourcePath}
            cmdPreview={cmdPreview}
            nodeFrag={nodeFrag}
            onShowFull={(c) => {
              if (c?.command) setCmdModal({ title: "完整链路命令", text: c.command });
            }}
          />
        </div>
        </div>
      </div>

      <PresetPanel
        open={presetOpen}
        onClose={() => setPresetOpen(false)}
        onApply={(g, label, mode) => applyGraph(g, label, mode)}
        currentGraph={() => toGraph(nodes, edges)}
        onToast={flash}
      />

      <CustomNodeEditor
        open={customOpen}
        onClose={() => setCustomOpen(false)}
        onChanged={() => forceRender()}
        onRemovedType={removeNodesOfType}
        onToast={flash}
      />

      {confirm && (
        <div
          onPointerDown={() => setConfirm(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15,23,42,0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 2000,
            fontFamily: "system-ui",
          }}
        >
          <div
            onPointerDown={(e) => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: 10, padding: 20, width: 340, boxShadow: "0 12px 40px rgba(0,0,0,0.3)" }}
          >
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8, color: "#1e293b" }}>{confirm.title}</div>
            <div style={{ fontSize: 12, color: "#475569", lineHeight: 1.6, marginBottom: 16 }}>{confirm.message}</div>
            {confirm.onRename && (
              <input
                value={renameInput}
                onChange={(e) => setRenameInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const r = confirm.onRename;
                    setConfirm(null);
                    r?.(renameInput.trim());
                  }
                }}
                placeholder="新文件名（可修改）"
                style={{ width: "100%", boxSizing: "border-box", fontSize: 12, padding: "6px 8px", marginBottom: 14, border: "1px solid #cbd5e1", borderRadius: 6, fontFamily: "monospace" }}
              />
            )}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              {confirm.onRename && (
                <button
                  onClick={() => {
                    const r = confirm.onRename;
                    setConfirm(null);
                    r?.(renameInput.trim());
                  }}
                  style={{ ...tbBtn, background: "#16a34a", color: "#fff", borderColor: "#16a34a" }}
                >
                  重命名
                </button>
              )}
              <button
                onClick={() => {
                  const no = confirm.onNo;
                  setConfirm(null);
                  no?.();
                }}
                style={{ ...tbBtn, background: "#fff" }}
              >
                取消
              </button>
              <button
                onClick={() => {
                  const yes = confirm.onYes;
                  setConfirm(null);
                  yes();
                }}
                style={{ ...tbBtn, background: "#2563eb", color: "#fff", borderColor: "#2563eb" }}
              >
                {confirm.yesLabel ?? "确定载入"}
              </button>
            </div>
          </div>
        </div>
      )}

      {ffmpegOpen && (
        <div
          onPointerDown={() => setFfmpegOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15,23,42,0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 2000,
            fontFamily: "system-ui",
          }}
        >
          <div
            onPointerDown={(e) => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: 10, padding: 20, width: 460, maxWidth: "92vw", boxShadow: "0 12px 40px rgba(0,0,0,0.3)" }}
          >
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4, color: ffmpeg?.available ? "#15803d" : "#b91c1c" }}>
              {ffmpeg?.available ? "ffmpeg 可用" : "未找到 ffmpeg 二进制"}
            </div>
            {ffmpeg && (
              <div style={{ fontSize: 12, color: "#475569", lineHeight: 1.5, marginBottom: 12, wordBreak: "break-all" }}>
                {ffmpeg.available ? `版本：${ffmpeg.version}` : ffmpeg.version}
              </div>
            )}

            {ffmpeg && !ffmpeg.available && (
              <>
                <div style={{ fontSize: 12, fontWeight: 700, color: "#334155", margin: "8px 0 6px" }}>1. 下载 Windows 版本（含 ffprobe 与依赖 DLL）</div>
                <div style={{ fontSize: 12, color: "#475569", lineHeight: 1.6, marginBottom: 6 }}>
                  推荐{" "}
                  <button
                    onClick={() => invoke("open_url", { url: "https://www.gyan.dev/ffmpeg/builds/" }).catch(() => {})}
                    style={{ color: "#2563eb", background: "none", border: "none", padding: 0, font: "inherit", cursor: "pointer", textDecoration: "underline" }}
                  >
                    gyan.dev 的 ffmpeg-release-essentials
                  </button>，
                  解压后取其中的 <code style={{ background: "#f1f5f9", padding: "1px 4px", borderRadius: 3 }}>ffmpeg.exe</code>、
                  <code style={{ background: "#f1f5f9", padding: "1px 4px", borderRadius: 3 }}>ffprobe.exe</code> 及同目录的
                  <code style={{ background: "#f1f5f9", padding: "1px 4px", borderRadius: 3 }}>av*.dll</code> 等文件。
                </div>

                <div style={{ fontSize: 12, fontWeight: 700, color: "#334155", margin: "10px 0 6px" }}>2. 把 ffmpeg.exe 等放进程序根目录的 ffmpeg_bin</div>
                <div style={{ fontSize: 11, color: "#64748b", lineHeight: 1.5, marginBottom: 6 }}>
                  将 ffmpeg.exe / ffprobe.exe / av*.dll 放进下面这个目录（启动时会自动建好；不存在就点「打开文件夹」新建并打开）：
                </div>
                <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 6, padding: "8px 10px", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {ffmpegRoot ? (
                    <>
                      <span style={{ fontSize: 11, color: ffmpegRoot.exists ? "#15803d" : "#b91c1c", fontFamily: "ui-monospace, monospace", flex: 1, minWidth: 0, wordBreak: "break-all" }}>
                        {ffmpegRoot.exists ? "✓ ffmpeg.exe 已就位" : "○ 尚未放置 ffmpeg.exe"}
                      </span>
                      <button
                        onClick={() => {
                          invoke("open_folder", { path: ffmpegRoot.path })
                            .then(() => invoke<FfmpegRoot>("ffmpeg_root_bin_dir").then(setFfmpegRoot).catch(() => {}))
                            .catch(() => {});
                          invoke<FfmpegStatus>("check_ffmpeg").then(setFfmpeg).catch(() => {});
                        }}
                        style={{ ...tbBtn, fontSize: 11, padding: "3px 8px" }}
                      >
                        打开文件夹
                      </button>
                    </>
                  ) : (
                    <span style={{ fontSize: 11, color: "#b91c1c" }}>无法确定资源目录，请手动放在 exe 同级 ffmpeg_bin 目录。</span>
                  )}
                </div>
                {ffmpegRoot && (
                  <div style={{ fontSize: 11, color: "#334155", fontFamily: "ui-monospace, monospace", wordBreak: "break-all", marginTop: 4 }}>
                    {ffmpegRoot.path}
                  </div>
                )}
                <div style={{ fontSize: 11, color: "#64748b", lineHeight: 1.5, marginTop: 8 }}>
                  放置后重新打开本软件即可自动识别。打包分发版默认查 <code style={{ background: "#f1f5f9", padding: "1px 4px", borderRadius: 3 }}>resources/ffmpeg_bin</code>（已将 ffmpeg_bin 随包携带）。
                </div>
              </>
            )}

            {/** 自定义 ffmpeg 目录：不想把二进制塞进程序目录时，可指向任意位置的 ffmpeg 文件夹 */}
            <div style={{ fontSize: 12, fontWeight: 700, color: "#334155", margin: "14px 0 6px" }}>自定义 ffmpeg 目录（可选）</div>
            <div style={{ fontSize: 11, color: "#64748b", lineHeight: 1.5, marginBottom: 6 }}>
              不想放进程序目录时，在此指定任意位置的 ffmpeg 文件夹（需含 ffmpeg.exe / ffprobe.exe）。设置后优先于默认查找。
            </div>
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 6, padding: "8px 10px", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: ffmpegCustom ? "#0f172a" : "#94a3b8", fontFamily: "ui-monospace, monospace", flex: 1, minWidth: 0, wordBreak: "break-all" }}>
                {ffmpegCustom ? ffmpegCustom : "（未设置，使用默认查找）"}
              </span>
              <button onClick={pickFfmpegDir} style={{ ...tbBtn, fontSize: 11, padding: "3px 8px" }}>浏览…</button>
              {ffmpegCustom && (
                <button onClick={clearFfmpegDir} style={{ ...tbBtn, fontSize: 11, padding: "3px 8px" }}>清除</button>
              )}
            </div>

            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
              <button onClick={() => setFfmpegOpen(false)} style={{ ...tbBtn, background: "#2563eb", color: "#fff", borderColor: "#2563eb" }}>
                知道了
              </button>
            </div>
          </div>
        </div>
      )}

      {cmdModal && (
        <div
          onPointerDown={() => setCmdModal(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15,23,42,0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 2000,
            fontFamily: "system-ui",
          }}
        >
          <div
            onPointerDown={(e) => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: 10, padding: 18, width: 640, maxWidth: "94vw", maxHeight: "86vh", display: "flex", flexDirection: "column", boxShadow: "0 12px 40px rgba(0,0,0,0.3)" }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#1e293b" }}>{cmdModal.title}</div>
              <button onClick={() => setCmdModal(null)} style={{ ...tbBtn, padding: "3px 10px" }}>关闭</button>
            </div>
            <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
              <div style={{ background: "#0f172a", color: "#e2e8f0", borderRadius: 6, padding: "10px 12px", height: "100%", overflow: "auto", border: "1px solid #1e293b", fontFamily: "ui-monospace, monospace", fontSize: 12, whiteSpace: "pre-wrap", lineHeight: 1.55 }}>
                {cmdModal.text}
              </div>
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(cmdModal.text).catch(() => {})}
                style={{ position: "absolute", top: 6, right: 6, fontSize: 10, padding: "2px 7px", borderRadius: 4, border: "1px solid #334155", background: "#1e293b", color: "#cbd5e1", cursor: "pointer", fontFamily: "system-ui" }}
              >
                复制
              </button>
            </div>
          </div>
        </div>
      )}
    </NodeActionsContext.Provider>
  );
}
