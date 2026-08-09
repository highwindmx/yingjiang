// 画布节点需要回调 App（删除自己等），用 Context 传，避免把函数塞进 node.data 破坏序列化。
import { createContext, useContext } from "react";

export interface NodeActions {
  onDelete: (id: string) => void;
}

export const NodeActionsContext = createContext<NodeActions>({ onDelete: () => {} });

export function useNodeActions(): NodeActions {
  return useContext(NodeActionsContext);
}
