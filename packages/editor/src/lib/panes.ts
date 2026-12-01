import { clamp } from './math';
// 三栏（算子面板 | 画布 | 右栏）怎么分一行的宽度。纯函数，Workspace 每次渲染算一遍。

interface SidePane {
  /** 记住的宽度：拖出来的、localStorage 里的。 */
  width: number;
  /** 最窄能缩到多少。 */
  min: number;
}

interface LeftPane extends SidePane {
  /** 左栏显示出来时另占的间距；收起后这一份也还给画布。 */
  gap: number;
}

/** 两侧都缩到最窄时，左栏还放不放得下（放不下就整个收起）。total 是这一行能分给三栏的宽。 */
export function leftPaneFits(
  total: number,
  left: Pick<LeftPane, 'min' | 'gap'>,
  right: Pick<SidePane, 'min'>,
  canvasMin: number,
): boolean {
  return left.gap + left.min + right.min + canvasMin <= total;
}

/** 窗口（或宿主给的容器）窄到放不下「两侧面板 + 最窄的画布」时，两侧面板让位：右栏先缩到它的最窄，
 *  不够再缩左栏；两侧都到最窄还放不下，左栏整个收起（返回的 left 为 null），地方给画布和右栏。
 *  left 为 null 表示用户本来就收着左栏。只算显示出来的宽度 —— 记住的宽度与左栏的开关都不动，
 *  窗口拉回来面板按原样回来。收起左栏后仍放不下时右栏停在最窄，剩下的由画布让。
 *  total 不大于 0（还没量到）时原样返回。 */
export function fitSidePanes(
  total: number,
  left: LeftPane | null,
  right: SidePane,
  canvasMin: number,
): { left: number | null; right: number } {
  if (!(total > 0)) return { left: left?.width ?? null, right: right.width };
  if (left && leftPaneFits(total, left, right, canvasMin)) {
    const over = left.width + right.width + canvasMin - (total - left.gap);
    const fromRight = clamp(over, 0, right.width - right.min);
    const fromLeft = clamp(over - fromRight, 0, left.width - left.min);
    return { left: left.width - fromLeft, right: right.width - fromRight };
  }
  return { left: null, right: clamp(total - canvasMin, right.min, right.width) };
}
