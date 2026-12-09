import type { Edge } from '@lyflow/react-flow';
import { useCallback, useEffect, useState, type RefObject } from 'react';

import { useUiStore } from '../store/ui';
import type { EdgeMenuState } from './EdgeContextMenu';
import type { ContextMenuState } from './NodeContextMenu';
import type { PaneMenuState } from './PaneContextMenu';

export function useCanvasContextMenu({ wrapper }: { wrapper: RefObject<HTMLDivElement | null> }) {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [edgeMenu, setEdgeMenu] = useState<EdgeMenuState | null>(null);
  const [paneMenu, setPaneMenu] = useState<PaneMenuState | null>(null);

  // -- 右键菜单（交互清单 P1 #24 #25 #27 + P2 #31）--------------------------
  const onNodeContextMenu = useCallback((e: React.MouseEvent, node: { id: string }) => {
    e.preventDefault();
    // 右键的节点如果不在选区里，就先把它选上 —— 否则菜单里的动作作用于谁很含糊
    const ui = useUiStore.getState();
    let before: ContextMenuState['before'] = null;
    if (!ui.selectedNodes.has(node.id)) {
      before = { nodes: [...ui.selectedNodes], edges: [...ui.selectedEdges] };
      ui.setSelection([node.id], []);
    }
    setEdgeMenu(null);
    setPaneMenu(null);
    setMenu({ nodeId: node.id, x: e.clientX, y: e.clientY, before });
  }, []);

  const onEdgeContextMenu = useCallback((e: React.MouseEvent, edge: Edge) => {
    e.preventDefault();
    setMenu(null);
    setPaneMenu(null);
    setEdgeMenu({ edgeId: edge.id, x: e.clientX, y: e.clientY });
  }, []);

  const onCanvasContextMenu = useCallback((e: React.MouseEvent) => {
    if (!(e.target instanceof Element) || !e.target.classList.contains('react-flow__pane')) return;
    e.preventDefault();
    setMenu(null);
    setEdgeMenu(null);
    setPaneMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const closeMenu = useCallback(() => {
    setMenu(null);
    setEdgeMenu(null);
    setPaneMenu(null);
  }, []);
  // 预览最大化之后画布看不见：右键菜单是 fixed 定位的，会浮在预览上面
  const viewerMax = useUiStore((s) => s.viewerMaximized);
  useEffect(() => {
    if (viewerMax) closeMenu();
  }, [viewerMax, closeMenu]);

  const onPaneClick = useCallback(() => {
    closeMenu();
    useUiStore.getState().clearAutoHint();
  }, [closeMenu]);

  // 右键菜单开着时：Esc 收起（并且只收起菜单 —— 以前 Esc 照样落到「退出子图」上，菜单还悬在那儿）；
  // 在菜单外面按下鼠标收起（以前只有点画布才收，点工具栏、检查器它留着）；滚轮缩放画布也收起（菜单是按屏幕坐标摆的，
  // 画布一动它就对不上节点了）
  const menuOpen = menu !== null || edgeMenu !== null || paneMenu !== null;
  useEffect(() => {
    if (!menuOpen) return;
    const owner = wrapper.current?.ownerDocument ?? document;
    const outside = (target: EventTarget | null) =>
      !(target instanceof Element && target.closest('.lyflow-ctxmenu'));
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    };
    const onPointer = (e: PointerEvent) => {
      if (outside(e.target)) closeMenu();
    };
    const onWheel = (e: WheelEvent) => {
      if (outside(e.target)) closeMenu();
    };
    owner.addEventListener('keydown', onKey, true);
    owner.addEventListener('pointerdown', onPointer, true);
    owner.addEventListener('wheel', onWheel, true);
    return () => {
      owner.removeEventListener('keydown', onKey, true);
      owner.removeEventListener('pointerdown', onPointer, true);
      owner.removeEventListener('wheel', onWheel, true);
    };
  }, [menuOpen, closeMenu, wrapper]);
  return {
    menu,
    edgeMenu,
    paneMenu,
    viewerMax,
    menuOpen,
    closeMenu,
    onNodeContextMenu,
    onEdgeContextMenu,
    onCanvasContextMenu,
    onPaneClick,
  };
}
