import test from 'node:test';
import assert from 'node:assert/strict';
import { geometryPaths } from '../index.js';

test('geometry paths keep algorithm values', () => {
  assert.deepEqual(
    geometryPaths({ kind: 'Line2D', hasSegment: true, start: [2, 3], end: [7, 9] }, 10),
    [{ points: [2, 3, 0, 7, 9, 0], loop: false }],
  );
  const circle = geometryPaths({ kind: 'Circle2D', center: [4, 7], radius: 3 }, 1)[0];
  assert.equal(circle.points.length, 216);
  for (let i = 0; i < circle.points.length; i += 3)
    assert.ok(Math.abs(Math.hypot(circle.points[i] - 4, circle.points[i + 1] - 7) - 3) < 1e-12);
  assert.deepEqual(geometryPaths({ kind: 'Circle2D', unit: 'px' }, 10), []);
});
