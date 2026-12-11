import { useEffect, useMemo, useState } from 'react';
import {
  poseCollection,
  poseScene2D,
  structuredScene,
  type SceneSpec,
} from '@lyflow/visualization';
import { exportCanvasPng } from '../lib/exportPng';
import type { OutputValue } from '../types/execution';
import type { RenderRequest } from '../transport/types';
import { useRenderedSvg } from '../hooks/useRenderedSvg';
import { clamp } from '../lib/math';

export function ResultScene({ value }: { value: OutputValue }) {
  const [selectedId, setSelectedId] = useState('');
  const [axes, setAxes] = useState(true);
  const [labels, setLabels] = useState(true);
  const [zoom, setZoom] = useState(1);
  useEffect(() => setSelectedId(''), [value]);
  const result = useMemo(() => {
    try {
      const poses = poseCollection(value);
      const scene =
        structuredScene(value) ??
        (poses?.dimension === 2
          ? poseScene2D(value, { selectedId, showAxes: axes, showLabels: labels })
          : null);
      return { poses, scene, error: '' };
    } catch (error) {
      return { poses: null, scene: null, error: String(error) };
    }
  }, [value, selectedId, axes, labels]);
  const request = useMemo<RenderRequest | null>(
    () => (result.scene ? { op: 'scene', scene: result.scene } : null),
    [result.scene],
  );
  const { url, pending, error } = useRenderedSvg(request, value);
  if (result.error) return <p role="alert">{result.error}</p>;
  if (!result.scene) return null;
  const scene: SceneSpec = result.scene;
  const png = async () => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d')!.drawImage(image, 0, 0);
    await exportCanvasPng(canvas, 'result-scene');
  };
  return (
    <section
      className="lyflow-result-scene"
      data-testid="result-scene"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          setZoom((value) => clamp(value * (event.key === 'ArrowUp' ? 1.25 : 0.8), 0.25, 4));
        }
      }}
    >
      <div className="lyflow-viewer__bar">
        <span>
          {scene.frame.id} · {scene.frame.unit}
        </span>
        <button
          className="lyflow-viewer__btn"
          type="button"
          aria-label="缩小结构化结果"
          onClick={() => setZoom((value) => Math.max(0.25, value / 1.25))}
        >
          −
        </button>
        <button className="lyflow-viewer__btn" type="button" onClick={() => setZoom(1)}>
          {Math.round(zoom * 100)}%
        </button>
        <button
          className="lyflow-viewer__btn"
          type="button"
          aria-label="放大结构化结果"
          onClick={() => setZoom((value) => Math.min(4, value * 1.25))}
        >
          +
        </button>
        {result.poses && (
          <>
            <select
              aria-label="工件身份"
              value={selectedId}
              onChange={(event) => setSelectedId(event.target.value)}
            >
              <option value="">全部 {result.poses.items.length}</option>
              {result.poses.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name || item.id} · {item.id}
                </option>
              ))}
            </select>
            <label>
              <input
                type="checkbox"
                checked={axes}
                onChange={(event) => setAxes(event.target.checked)}
              />
              方向
            </label>
            <label>
              <input
                type="checkbox"
                checked={labels}
                onChange={(event) => setLabels(event.target.checked)}
              />
              标签
            </label>
          </>
        )}
        {pending && <span role="status">渲染中…</span>}
        <a
          className="lyflow-viewer__btn"
          href={url && !pending ? url : undefined}
          aria-disabled={!url || pending}
          download="result-scene.svg"
        >
          SVG
        </a>
        <button
          className="lyflow-viewer__btn"
          type="button"
          disabled={!url || pending}
          onClick={() => void png()}
        >
          PNG
        </button>
      </div>
      <div className="lyflow-result-scene__viewport" aria-busy={pending}>
        {error ? <p role="alert">{error}</p> : null}
        {url ? (
          <img
            src={url}
            style={{ width: `${zoom * 100}%`, opacity: pending ? 0.5 : 1 }}
            alt={`结构化结果 ${scene.frame.id}，单位 ${scene.frame.unit}`}
          />
        ) : null}
      </div>
    </section>
  );
}
