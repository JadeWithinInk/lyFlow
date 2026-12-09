import type { ReactFlowInstance } from '@lyflow/react-flow';
import { useEffect, useRef, type RefObject } from 'react';

import { useLatest } from '../hooks/useLatest';
import { levelView, rectOf, type MeasuredSizes } from '../lib/canvasLevel';
import { viewportMs } from '../lib/motion';
import { revealShift } from '../lib/placement';
import { useUiStore } from '../store/ui';

export function useCanvasReveal({
  wrapper,
  measured,
  motionOn,
  fitView,
  getViewport,
  setCenter,
}: {
  wrapper: RefObject<HTMLDivElement | null>;
  measured: MeasuredSizes;
  motionOn: boolean;
  fitView: ReactFlowInstance['fitView'];
  getViewport: ReactFlowInstance['getViewport'];
  setCenter: ReactFlowInstance['setCenter'];
}) {
  // 诊断、子图节点上的错误文字点进来（ui.revealNode）：等这一层画出来，把那个节点移进视野。
  // 不放大过 1:1 —— 只框一个节点的话 fitView 会把它放得满屏
  const revealRequest = useUiStore((s) => s.revealRequest);
  // 键盘沿连线走时那次平移的终点（动画还没走完时下一步按它算）
  const followTarget = useRef<{ x: number; y: number; zoom: number } | null>(null);
  // 动效开关经 ref 读：切换开关不该把上一次的请求再执行一遍
  const motionRef = useLatest(motionOn);
  useEffect(() => {
    if (!revealRequest) return;
    if (revealRequest.follow) {
      // 键盘沿连线走（ui.followNode）：只挪最少的一点把它移进视野（不缩放，走长链时画面不来回跳），移到了再把焦点给它 ——
      // 只渲染视野里的节点时它这时才挂上；先给焦点的话 React Flow 自己的「聚焦即平移」会把我们的动画打断
      const id = revealRequest.nodeId;
      const host = wrapper.current;
      const box = host?.getBoundingClientRect();
      // 画布收起来了（参数面板 / 预览最大化）：只换选中，不挪、不抢焦点（不然方向键会在看不见的地方挪节点）
      if (!host || !box || box.width < 1 || box.height < 1) return;
      const doc = host.ownerDocument;
      const focusedBefore = doc.activeElement;
      const pane = { width: box.width, height: box.height };
      const rect = rectOf(levelView(), id, measured.current);
      // 上一次的平移还在动画里：按它的终点算，不按半路上的那一帧（不然算出来不用挪，等它停下新节点反倒出了视野）
      const view = followTarget.current ?? getViewport();
      const inset = {
        top: 40 + (useUiStore.getState().path.length > 0 ? 32 : 0),
        right: 40,
        bottom: 40,
        left: 40,
      };
      let center = revealShift(view, pane, rect, inset);
      // 右下角的小地图不透明：挪完压在它底下就再往上让一让
      const mm = host.querySelector('.react-flow__minimap')?.getBoundingClientRect();
      if (mm && mm.width > 0) {
        const final = center
          ? { x: pane.width / 2 - center.x * view.zoom, y: pane.height / 2 - center.y * view.zoom }
          : view;
        const sx = rect.x * view.zoom + final.x;
        const sy = rect.y * view.zoom + final.y;
        const hit =
          sx < mm.right - box.left &&
          sx + rect.w * view.zoom > mm.left - box.left &&
          sy < mm.bottom - box.top &&
          sy + rect.h * view.zoom > mm.top - box.top;
        if (hit)
          center = revealShift(view, pane, rect, {
            ...inset,
            bottom: Math.max(inset.bottom, box.bottom - mm.top + 8),
          });
      }
      let cancelled = false;
      void (async () => {
        if (center) {
          const target = {
            x: pane.width / 2 - center.x * view.zoom,
            y: pane.height / 2 - center.y * view.zoom,
            zoom: view.zoom,
          };
          followTarget.current = target;
          const reached = await setCenter(center.x, center.y, {
            zoom: view.zoom,
            duration: viewportMs(motionRef.current),
          });
          if (followTarget.current === target) followTarget.current = null;
          if (!reached) return;
        }
        for (let i = 0; i < 30 && !cancelled; i += 1) {
          // 这期间焦点被别的接走了（开了搜索、查找节点、改名框）：不抢回来。落回编辑器根元素（画布的祖先）的不算 ——
          // 搜索弹层选完一关，焦点先掉回 body、再被根元素收回去
          const active = doc.activeElement;
          if (
            active !== focusedBefore &&
            active !== doc.body &&
            !(active && (host.contains(active) || active.contains(host)))
          )
            return;
          const el = host.querySelector<HTMLElement>(
            `.react-flow__node[data-id="${CSS.escape(id)}"]`,
          );
          if (el) {
            el.focus({ preventScroll: true });
            // 刚加的节点量出大小之前是 visibility: hidden，focus 不生效：下一帧再试
            if (doc.activeElement === el) return;
          }
          await new Promise((r) => requestAnimationFrame(r));
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(() => {
      void fitView({
        nodes: [{ id: revealRequest.nodeId }],
        duration: viewportMs(motionRef.current),
        maxZoom: 1,
        padding: '18.75%',
      });
    }, 60);
    return () => clearTimeout(timer);
  }, [revealRequest, fitView, motionRef, getViewport, setCenter, wrapper, measured]);
}
