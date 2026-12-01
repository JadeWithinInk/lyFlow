// 左侧算子面板。分类树完全由 manifest 的 category 推导，前端不硬编码分类名。
// 三种加节点的方式：拖到画布、双击、画布上双击搜索 —— 因为三种人都会试。

import { useReactFlow, useStore as useFlowStore } from '@xyflow/react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { addNodeWithAutoConnect, insertSnippet } from '../lib/insert';
import { FIELD_LABELS, searchOperators, searchSnippets, type OperatorHit } from '../lib/search';
import { useManifestStore, useSnippets } from '../store/manifest';
import { useUiStore } from '../store/ui';
import type { OperatorDesc, SnippetDesc } from '../types/manifest';

/** 拖到画布时用的 MIME。GraphCanvas 的 onDrop 读它。 */
export const OPERATOR_DND_MIME = 'application/lyflow-operator';
/** 片段（m8-plan L14）拖到画布时用的 MIME，值是片段 id。 */
export const SNIPPET_DND_MIME = 'application/lyflow-snippet';

/** 画布可视区中心的画布坐标。双击添加时落在这里，比写死原点合理。 */
function useViewportCenter() {
  const { screenToFlowPosition } = useReactFlow();
  // 这个编辑器自己的画布：document.querySelector 在一页有两个画布时会拿到第一个
  const flowRoot = useFlowStore((s) => s.domNode);
  return () => {
    const pane = flowRoot?.querySelector('.react-flow__pane');
    const rect = pane?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  };
}

function SnippetRow({ snippet }: { snippet: SnippetDesc }) {
  const viewportCenter = useViewportCenter();
  const missing = useManifestStore(
    (s) => snippet.nodes.filter((n) => !s.operatorsById.has(n.op)).length,
  );
  return (
    <button
      type="button"
      className={`lyflow-op-row lyflow-op-row--snippet${missing > 0 ? ' lyflow-is-missing' : ''}`}
      data-snippet-id={snippet.id}
      data-testid={`snippet-${snippet.id}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(SNIPPET_DND_MIME, snippet.id);
        e.dataTransfer.effectAllowed = 'copy';
      }}
      onDoubleClick={() => insertSnippet(snippet, viewportCenter())}
      title={`${snippet.doc ?? ''}${missing > 0 ? `\n（${missing} 个节点的算子当前 core 没有）` : ''}`}
    >
      <span className="lyflow-op-row__label">
        <span className="lyflow-op-row__glyph" aria-hidden>
          ⧉
        </span>
        {snippet.label}
      </span>
      <span className="lyflow-op-row__id">
        {snippet.nodes.length} 节点
        {snippet.source ? ' · 用户' : snippet.pack ? ` · ${snippet.pack}` : ''}
      </span>
    </button>
  );
}

/** 片段库（m8-plan L14）：拖到画布或双击插入，插入就是带自动连线的粘贴。 */
function SnippetBranch({ query }: { query: string }) {
  const snippets = useSnippets();
  const [open, setOpen] = useState(true);
  // 与搜索弹层同一套模糊匹配：两处搜同一个词，片段一处有一处没有会让人以为没装上
  const shown = query.trim() ? searchSnippets(snippets, query).map((h) => h.snippet) : snippets;
  if (shown.length === 0) return null;
  return (
    <div
      className="lyflow-tree-branch lyflow-tree-branch--snippets"
      data-testid="snippet-library"
      style={{ ['--depth' as string]: 0 }}
    >
      <button
        type="button"
        className="lyflow-tree-branch__head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`lyflow-tree-branch__caret${open ? ' lyflow-is-open' : ''}`} aria-hidden>
          ▸
        </span>
        片段
        <span className="lyflow-tree-branch__count">{shown.length}</span>
      </button>
      {open && (
        <div className="lyflow-tree-branch__body">
          {shown.map((s) => (
            <SnippetRow key={s.id} snippet={s} />
          ))}
        </div>
      )}
    </div>
  );
}

/** 最近用过的算子（空查询时排在分类树前面）。一个都没有时不出现。 */
function RecentBranch() {
  const recentOps = useUiStore((s) => s.recentOps);
  const operatorsById = useManifestStore((s) => s.operatorsById);
  const inspected = useUiStore((s) => s.inspectedOperator);
  const [open, setOpen] = useState(true);
  const ops = recentOps.flatMap((id) => {
    const op = operatorsById.get(id);
    return op ? [op] : [];
  });
  if (ops.length === 0) return null;
  return (
    <div
      className="lyflow-tree-branch lyflow-tree-branch--recent"
      data-testid="palette-recent"
      style={{ ['--depth' as string]: 0 }}
    >
      <button
        type="button"
        className="lyflow-tree-branch__head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`lyflow-tree-branch__caret${open ? ' lyflow-is-open' : ''}`} aria-hidden>
          ▸
        </span>
        最近使用
        <span className="lyflow-tree-branch__count">{ops.length}</span>
      </button>
      {open && (
        <div className="lyflow-tree-branch__body">
          {ops.map((op) => (
            <OperatorRow key={op.id} op={op} active={op.id === inspected} />
          ))}
        </div>
      )}
    </div>
  );
}

interface TreeNode {
  name: string;
  path: string;
  children: Map<string, TreeNode>;
  operators: OperatorDesc[];
}

function emptyNode(name: string, path: string): TreeNode {
  return { name, path, children: new Map(), operators: [] };
}

function buildTree(operators: readonly OperatorDesc[]): TreeNode {
  const root = emptyNode('', '');
  for (const op of operators) {
    const segments = op.category.split('/').filter(Boolean);
    let cursor = root;
    let path = '';
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment;
      let child = cursor.children.get(segment);
      if (!child) {
        child = emptyNode(segment, path);
        cursor.children.set(segment, child);
      }
      cursor = child;
    }
    cursor.operators.push(op);
  }
  return root;
}

function Highlight({ text, indices }: { text: string; indices: readonly number[] }) {
  if (indices.length === 0) return <>{text}</>;
  const marked = new Set(indices);
  const parts: React.ReactNode[] = [];
  let buffer = '';
  let bufferMarked = false;

  const flush = (key: number) => {
    if (!buffer) return;
    parts.push(bufferMarked ? <mark key={key}>{buffer}</mark> : <span key={key}>{buffer}</span>);
    buffer = '';
  };

  for (let i = 0; i < text.length; i++) {
    const isMarked = marked.has(i);
    if (isMarked !== bufferMarked) {
      flush(i);
      bufferMarked = isMarked;
    }
    buffer += text[i];
  }
  flush(text.length);
  return <>{parts}</>;
}

function OperatorRow({
  op,
  active,
  hit,
}: {
  op: OperatorDesc;
  active: boolean;
  hit?: OperatorHit;
}) {
  const setInspected = useUiStore((s) => s.setInspectedOperator);
  const viewportCenter = useViewportCenter();
  const highlightLabel = hit?.fieldIndex === 0 ? hit.indices : [];

  return (
    <button
      type="button"
      className={`lyflow-op-row${active ? ' lyflow-is-active' : ''}`}
      aria-pressed={active}
      data-op-id={op.id}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(OPERATOR_DND_MIME, op.id);
        e.dataTransfer.effectAllowed = 'copy';
      }}
      onClick={() => setInspected(op.id)}
      onDoubleClick={() => {
        // 拖拽是精确落点的方式，双击是图省事的方式，都得有；两者都按类型自动连线（L13）。
        addNodeWithAutoConnect(op.id, viewportCenter());
      }}
      title={op.doc}
    >
      <span className="lyflow-op-row__label">
        <Highlight text={op.label} indices={highlightLabel} />
      </span>
      <span className="lyflow-op-row__id">{op.id}</span>
      {hit && hit.fieldIndex > 0 && (
        <span className="lyflow-op-row__why">{FIELD_LABELS[hit.fieldIndex]}</span>
      )}
    </button>
  );
}

function TreeBranch({ node, depth }: { node: TreeNode; depth: number }) {
  const [open, setOpen] = useState(true);
  const inspected = useUiStore((s) => s.inspectedOperator);
  const childBranches = [...node.children.values()];

  return (
    <div className="lyflow-tree-branch" style={{ ['--depth' as string]: depth }}>
      <button
        type="button"
        className="lyflow-tree-branch__head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`lyflow-tree-branch__caret${open ? ' lyflow-is-open' : ''}`} aria-hidden>
          ▸
        </span>
        {node.name}
        <span className="lyflow-tree-branch__count">
          {node.operators.length + childBranches.length}
        </span>
      </button>
      {open && (
        <div className="lyflow-tree-branch__body">
          {childBranches.map((child) => (
            <TreeBranch key={child.path} node={child} depth={depth + 1} />
          ))}
          {node.operators.map((op) => (
            <OperatorRow key={op.id} op={op} active={op.id === inspected} />
          ))}
        </div>
      )}
    </div>
  );
}

export function NodePalette({ onClose }: { onClose?: (() => void) | undefined }) {
  const operators = useManifestStore((s) => s.bundle?.operators);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const all = useMemo(() => operators ?? [], [operators]);
  const hits = useMemo(() => searchOperators(all, query), [all, query]);
  const tree = useMemo(() => buildTree(all), [all]);

  useEffect(() => setCursor(0), [query]);

  useEffect(() => {
    if (!query.trim() || hits.length === 0) return;
    const id = hits[Math.min(cursor, hits.length - 1)]?.op.id;
    if (!id) return;
    listRef.current
      ?.querySelector(`[data-op-id="${CSS.escape(id)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [cursor, hits, query]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
      e.stopPropagation();
      return;
    }
    if (!query.trim() || hits.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(c + 1, hits.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = hits[Math.min(cursor, hits.length - 1)];
      if (hit) useUiStore.getState().setInspectedOperator(hit.op.id);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setQuery('');
    }
  };

  const searching = query.trim().length > 0;

  return (
    <div className="lyflow-palette">
      <header className="lyflow-workspace-heading">
        <span className="lyflow-workspace-heading__icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <rect x="3" y="3" width="7" height="7" rx="2" />
            <rect x="14" y="3" width="7" height="7" rx="2" />
            <rect x="3" y="14" width="7" height="7" rx="2" />
            <path d="M14 17.5h7m-3.5-3.5v7" />
          </svg>
        </span>
        <h2>算子库</h2>
        <span className="lyflow-workspace-heading__count">
          {searching ? hits.length : all.length}
        </span>
        {onClose && (
          <button
            className="qs-btn icon xs"
            type="button"
            data-testid="palette-close"
            aria-label="收起算子库"
            onClick={onClose}
          >
            ×
          </button>
        )}
      </header>
      <div className="lyflow-palette__search">
        <svg
          className="lyflow-palette__search-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          aria-hidden="true"
        >
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="m16 16 4.5 4.5" />
        </svg>
        <input
          type="search"
          aria-label="搜索算子"
          value={query}
          placeholder="搜索名称或关键词…"
          title="支持中文、英文、缩写和模糊搜索"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          spellCheck={false}
        />
      </div>

      <div className="lyflow-palette__list" ref={listRef}>
        <SnippetBranch query={query} />
        {searching ? (
          hits.length === 0 ? (
            <p className="lyflow-palette__empty">没有匹配的算子</p>
          ) : (
            hits.map((hit, i) => (
              <OperatorRow
                key={hit.op.id}
                op={hit.op}
                hit={hit}
                active={i === Math.min(cursor, hits.length - 1)}
              />
            ))
          )
        ) : (
          <>
            <RecentBranch />
            {[...tree.children.values()].map((child) => (
              <TreeBranch key={child.path} node={child} depth={0} />
            ))}
          </>
        )}
      </div>

      <p className="lyflow-palette__tip">
        <span aria-hidden="true">↗</span> 拖入画布或双击添加 · 单击查看说明
      </p>
    </div>
  );
}
