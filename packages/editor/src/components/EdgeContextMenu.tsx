// 连线的右键菜单：插入算子、查看内容、在此插入 Reroute、删除连线。

import { useRef } from 'react';

import { useMenuPlacement } from '../hooks/useMenuPlacement';
import { useGraphStore } from '../store/graph';

export interface EdgeMenuState {
  edgeId: string;
  x: number;
  y: number;
}

export function EdgeContextMenu({
  menu,
  onInsertOp,
  onPeek,
  onReroute,
  onClose,
}: {
  menu: EdgeMenuState;
  /** 在右键处打开算子搜索，选中的插到这条线中间。 */
  onInsertOp: (edgeId: string, at: { x: number; y: number }) => void;
  onPeek: (edgeId: string, at: { x: number; y: number }) => void;
  onReroute: (edgeId: string, at: { x: number; y: number }) => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const style = useMenuPlacement(box, { x: menu.x, y: menu.y });
  const at = { x: menu.x, y: menu.y };
  const locked = useGraphStore((s) => s.topologyLocked);
  return (
    <div
      ref={box}
      className="qs-popover lyflow-ctxmenu"
      style={style}
      data-testid="edge-context-menu"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        data-testid="edge-ctx-insert"
        disabled={locked}
        onClick={() => {
          onClose();
          onInsertOp(menu.edgeId, at);
        }}
      >
        插入算子…
      </button>
      <button
        type="button"
        data-testid="edge-ctx-peek"
        onClick={() => {
          onPeek(menu.edgeId, at);
          onClose();
        }}
      >
        查看内容
      </button>
      <button
        type="button"
        data-testid="edge-ctx-reroute"
        disabled={locked}
        onClick={() => {
          onReroute(menu.edgeId, at);
          onClose();
        }}
      >
        在此插入 Reroute
      </button>
      <button
        type="button"
        data-testid="edge-ctx-delete"
        disabled={locked}
        onClick={() => {
          useGraphStore.getState().disconnect([menu.edgeId]);
          onClose();
        }}
      >
        删除连线
      </button>
    </div>
  );
}
