export * from './results.js';

export function geometryPaths(v, span) {
  if (!v || v.unit === 'px') return [];
  const path = (points, loop = false) => ({ points, loop });
  switch (v.kind) {
    case 'Box2D': {
      const [x0, y0] = v.min ?? [0, 0],
        [x1, y1] = v.max ?? [0, 0];
      return [path([x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0], true)];
    }
    case 'Line2D': {
      if (v.hasSegment && v.start && v.end)
        return [path([v.start[0], v.start[1], 0, v.end[0], v.end[1], 0])];
      const [x, y] = v.point ?? [0, 0],
        [dx, dy] = v.dir ?? [1, 0],
        n = Math.hypot(dx, dy) || 1,
        h = span / 2;
      return [path([x - (dx / n) * h, y - (dy / n) * h, 0, x + (dx / n) * h, y + (dy / n) * h, 0])];
    }
    case 'Circle2D': {
      const [x, y] = v.center ?? [0, 0],
        r = v.radius ?? 0,
        points = [];
      for (let i = 0; i < 72; i++) {
        const t = (i * Math.PI) / 36;
        points.push(x + r * Math.cos(t), y + r * Math.sin(t), 0);
      }
      return [path(points, true)];
    }
    case 'Point2D': {
      const [x, y] = v.p ?? [0, 0],
        s = span * 0.01 || 0.001;
      return [path([x - s, y, 0, x + s, y, 0]), path([x, y - s, 0, x, y + s, 0])];
    }
    default:
      return [];
  }
}
