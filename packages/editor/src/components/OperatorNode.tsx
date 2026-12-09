import { PythonLibraryGuide } from './PythonLibrary';
// 画布上的算子节点。按 op id 现查 manifest，不把算子描述塞进节点 data ——
// 这是热重载的前提：推一份新 manifest 进 store，节点外观自动跟着变。

import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@lyflow/react-flow';
import { memo, useEffect, useRef, useState } from 'react';

import { augmentOperators, describeEventNode } from '../lib/subgraph';
import { ANY } from '../lib/typecheck';
import type { OperatorNodeData } from '../lib/mapping';
import { MAX_NODE_READINGS, readingsOf } from '../lib/outputs';
import { useNodeStale } from '../store/cache';
import { useNodeExecution } from '../store/execution';
import { useGraphStore } from '../store/graph';
import { useManifestStore } from '../store/manifest';
import { useUiStore } from '../store/ui';
import { errorsOf, useNodeValidation } from '../store/validation';
import type { NodeStats } from '../types/execution';
import type { Port } from '../types/manifest';
import { NodeRunButton } from './NodeRunButton';
import { useNodeMotion } from './useNodeMotion';

/** 「12.3 万点」比「123456」好读得多，而节点上的空间只有一行。 */
function formatCount(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`;
  return String(n);
}

/** 节点底栏的规模：图像是「宽×高」（像素数读成「25.6 万」没有意义），其余是元素数。 */
function formatSize(stats: NodeStats): string {
  const first = stats.outputs?.[0];
  if (first?.type === 'Image' && first.value?.width !== undefined) {
    return `${first.value.width}×${first.value.height}`;
  }
  const count = formatCount(stats.elementCount ?? 0);
  return first?.type === 'PointCloud' ? `${count}点` : count;
}

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

interface PortHandleProps {
  nodeId: string;
  port: Port;
  side: 'input' | 'output';
  index: number;
  /** Any 端口推导出的实际类型，null = 还推不出来（E6）。 */
  anyType: string | null;
}

function PortHandle({ nodeId, port, side, index, anyType }: PortHandleProps) {
  const type = port.type === ANY ? (anyType ?? ANY) : port.type;
  const color = useManifestStore((s) => s.typesByName.get(type)?.color ?? '#6b7280');
  // 拖线中的兼容性可视化（交互清单 P1 #20）：能落的高亮，不能落的置灰；已接着线、松上去会换掉来源的标「替换」
  const verdict = useUiStore((s) => {
    if (!s.pendingFrom) return '';
    const key = `${nodeId}:${port.name}`;
    if (s.pendingFrom.side === side) return '';
    if (s.compatiblePorts.has(key)) return 'compatible';
    return s.replacePorts.has(key) ? 'replace' : 'incompatible';
  });
  // 自动连线没能唯一确定（m8-plan L13）：没连上的输入与它的每个候选输出都亮出来
  const auto = useUiStore((s) => {
    const hint = s.autoHint;
    if (!hint) return '';
    const key = `${nodeId}:${port.name}`;
    if (side === 'input' && hint.targets.has(key)) return 'target';
    if (side === 'output' && hint.candidates.has(key)) return 'candidate';
    return '';
  });
  // 鼠标指着的连线的一端（docs/motion-plan.md H3）
  const edgeEnd = useUiStore((s) => {
    const e = s.hoverEdge;
    if (!e) return false;
    const end = side === 'input' ? e.to : e.from;
    return end.node === nodeId && end.port === port.name;
  });
  const isInput = side === 'input';
  const optional = isInput && port.required === false;
  // 两条端口级执行语义（ADR-0016）。用角标而不是换颜色：颜色是类型的语言。
  const acceptsError = isInput && port.acceptsError === true;
  const lazy = isInput && port.lazy === true;
  const marks = [acceptsError ? '接受上游的错误值' : '', lazy ? '惰性：被 demand 时才调度' : '']
    .filter(Boolean)
    .join('；');

  return (
    <div
      className={`lyflow-node-port lyflow-node-port--${side}${verdict ? ` lyflow-node-port--${verdict}` : ''}${
        auto ? ` lyflow-node-port--auto-${auto}` : ''
      }${edgeEnd ? ' lyflow-node-port--edge-end' : ''}`}
      style={{ ['--i' as string]: index }}
      data-port-verdict={verdict || undefined}
      data-auto-hint={auto || undefined}
      data-port-accepts-error={acceptsError ? '1' : undefined}
      data-port-lazy={lazy ? '1' : undefined}
      data-testid={`port-${nodeId}-${port.name}`}
    >
      <Handle
        id={port.name}
        type={isInput ? 'target' : 'source'}
        position={isInput ? Position.Left : Position.Right}
        className="lyflow-node-port__handle"
        // --lyflow-port-color 给 hover 光晕用（H4）：box-shadow 要用端口自己的类型色
        style={{ background: color, borderColor: color, ['--lyflow-port-color' as string]: color }}
      />
      <span
        className="lyflow-node-port__label"
        title={`${type}${port.doc ? ' — ' + port.doc : ''}${marks ? ` (${marks})` : ''}`}
      >
        {port.label || port.name}
        {optional && <em className="lyflow-node-port__opt">?</em>}
        {acceptsError && <em className="lyflow-node-port__mark lyflow-node-port__mark--err">!</em>}
        {lazy && <em className="lyflow-node-port__mark lyflow-node-port__mark--lazy">~</em>}
      </span>
    </div>
  );
}

/** 双击标题或 F2 就地改名（交互清单 P1 #25）。空串、或改成和算子名一样 = 回到 manifest 的 label。
 *  没改就不提交：以前双击标题再点走，节点就被写上一个等于算子名的自定义标题 —— 图标成改过、多一条撤销，
 *  以后算子改名它也跟不上。 */
function TitleEditor({ id, title, label }: { id: string; title: string | null; label: string }) {
  const [text, setText] = useState(title ?? label);
  const input = useRef<HTMLInputElement>(null);
  const onDone = () => useUiStore.getState().setRenamingNode(null);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const commit = () => {
    const typed = text.trim();
    const next = typed && typed !== label ? typed : null;
    if (next !== title) useGraphStore.getState().renameNode(id, next);
    onDone();
  };

  return (
    <input
      ref={input}
      className="lyflow-node__rename"
      data-testid={`node-rename-${id}`}
      value={text}
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') onDone();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}

function OperatorNodeImpl({ id, data, selected }: NodeProps) {
  const { opId, title, collapsed, bypass, anyType, subgraphId, library } = data as OperatorNodeData;
  const base = useManifestStore((s) => s.operatorsById);
  const subgraphs = useGraphStore((s) => s.doc.subgraphs);
  const op = augmentOperators(base, subgraphs).get(opId);
  // 换了算子（右键「换成别的算子…」）：端口变了，让 React Flow 重新量一遍把手，留下的线接到新位置上
  // （挂上时不量：React Flow 自己量过了，大图上几百个节点各多量一遍白费）
  const updateInternals = useUpdateNodeInternals();
  const shownOp = useRef(opId);
  useEffect(() => {
    if (shownOp.current === opId) return;
    shownOp.current = opId;
    updateInternals(id);
  }, [id, opId, updateInternals]);
  // 执行状态从独立的 store 现查（P0 #14）：放进节点 data 的话，
  // 每来一条事件就要重建整个节点数组，几十个节点的图会肉眼可见地卡。
  const exec = useNodeExecution(id);
  // 精确到节点的 stale（交互清单 P1 #23）：判定在 C++，这里只读结论（ADR-0007）
  const stale = useNodeStale(id);
  // 实时校验（m8-plan L16）：拼的时候就标红，不等运行。只看 error，warning 进 Inspector。
  const invalid = errorsOf(useNodeValidation(id));
  const renaming = useUiStore((s) => s.renamingNode === id);
  // 鼠标指着的连线从这里出发或到这里（docs/motion-plan.md H3）
  const edgeEnd = useUiStore(
    (s) => s.hoverEdge !== null && (s.hoverEdge.from.node === id || s.hoverEdge.to.node === id),
  );
  // 进场、完成闪光、错误抖动（N2 / S1 / S2）。放在「算子缺失」的早退之前：hook 的个数不能变
  const root = useRef<HTMLDivElement>(null);
  const fx = useRef<HTMLSpanElement>(null);
  const head = useRef<HTMLDivElement>(null);
  useNodeMotion(id, exec?.state ?? 'idle', { root, fx, head });
  // 子图 / 库算子节点上的错误来自内部的某个节点（ADR-0010 的路径 id）：写明是谁，点了打开到它。
  // selector 只在有错误来源时才去解析，返回的是一个字符串 —— 节点不会因为文档的别处变了而重渲。
  // 同样放在早退之前（hook 的个数不能变：算子缺失 ↔ 有算子之间切换时 React 会直接崩）
  const errorSource = exec?.errorSource;
  const errorWho = useGraphStore((s) => {
    if (!errorSource) return null;
    const names = describeEventNode(s.doc, base, errorSource).names;
    return names[names.length - 1] ?? null;
  });

  // 算子在当前 core 里不存在：可能是打开了别人存的图，也可能是热重载删掉了它。
  // 必须显式画出来 —— 静默渲染成空节点会让人以为图坏了（1.5）。
  if (!op) {
    return (
      <div
        className={`lyflow-node lyflow-node--missing${selected ? ' lyflow-is-selected' : ''}`}
        data-node-state="missing"
        data-testid={`node-${id}`}
      >
        <div className="lyflow-node__head">算子缺失</div>
        <div className="lyflow-node__missing-body">
          <code>{opId}</code>
          <span>当前 core 未注册</span>
          {opId.startsWith('py.') && <PythonLibraryGuide />}
        </div>
      </div>
    );
  }

  const rows = Math.max(op.inputs.length, op.outputs.length);
  const state = exec?.state ?? 'idle';
  const errorText = exec?.errors[0]?.message;
  const revealError = () => {
    if (!errorSource) return;
    const r = describeEventNode(useGraphStore.getState().doc, base, errorSource).reveal;
    if (r)
      useUiStore
        .getState()
        .revealNode(r.path, r.localId, r.exact ? exec?.errors[0]?.paramPath : undefined);
  };
  // 只被惰性端口依赖、这次没被 demand（ADR-0016）。画成半透明，与「命中缓存」区分开。
  const notDemanded = exec?.stats?.reason === 'not_demanded';
  const classes = [
    'lyflow-node',
    selected ? 'lyflow-is-selected' : '',
    state !== 'idle' ? `lyflow-node--${state}` : '',
    // stale 是虚线框，不是换颜色：颜色已经被状态占满了，再加一种就没人分得清
    stale ? 'lyflow-is-stale' : '',
    // 静音整体半透明加斜纹，一眼看得出这个节点这次不算
    bypass ? 'lyflow-is-bypassed' : '',
    notDemanded ? 'lyflow-is-not-demanded' : '',
    subgraphId || library ? 'lyflow-node--sub' : '',
    invalid.length > 0 ? 'lyflow-is-invalid' : '',
    edgeEnd ? 'lyflow-is-edge-end' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const cached = exec?.stats?.cached === true;
  // 出错 / 取消 / 运行中的事件不带 stats，节点表里留着的是上一次的（单节点运行不清节点表）：那时不写读数与判定 ——
  // 一个刚出错的节点旁边挂着上一次的「6.414 mm OK」比元素数还误导
  const readings = state === 'done' || state === 'skipped' ? readingsOf(exec?.stats?.outputs) : [];
  // 输出能不能取，认 outputsAvailable 而不是认 state：skipped 既可能是「算过了，输出照样在」
  // 也可能是「这一支根本没被需要，什么都没有」。只在 skipped 时用，那时 core 一定带着 stats。
  const outputsAvailable = exec?.stats?.outputsAvailable === true;
  const skipLabel = !outputsAvailable ? '未被需要' : cached ? '已缓存' : '静音';
  const skipReason = !outputsAvailable
    ? '未被需要：这一支这次没被 demand，没有输出可取'
    : cached
      ? '已缓存：命中缓存未重算，输出可取'
      : bypass
        ? '已静音：输入直接透传，输出可取'
        : '输出可取';

  return (
    <div
      ref={root}
      className={classes}
      data-node-state={state}
      data-stale={stale ? '1' : '0'}
      data-bypass={bypass ? '1' : '0'}
      data-not-demanded={notDemanded ? '1' : '0'}
      data-subgraph={subgraphId ?? undefined}
      data-library={library ? '1' : undefined}
      data-invalid={invalid.length > 0 ? '1' : '0'}
      data-testid={`node-${id}`}
    >
      {/* 光晕层：进场与状态闪光都画在它身上，不去动 .node 自己的 box-shadow（那是选中/状态的） */}
      <span ref={fx} className="lyflow-node__fx" aria-hidden="true" />
      <div
        ref={head}
        className="lyflow-node__head"
        title={errorText ?? op.doc}
        onDoubleClick={(e) => {
          e.stopPropagation();
          useUiStore.getState().setRenamingNode(id);
        }}
      >
        {renaming ? (
          <TitleEditor id={id} title={title} label={op.label} />
        ) : (
          <span className="lyflow-node__title">{title ?? op.label}</span>
        )}
        {(subgraphId || library) && (
          <span
            className="lyflow-node__badge lyflow-node__badge--sub"
            data-testid={`node-subbadge-${id}`}
            title={subgraphId ? '子图：双击进入' : '库算子：右键可展开为内联子图'}
          >
            {subgraphId ? '⧉' : 'L'}
          </span>
        )}
        {bypass && (
          <span className="lyflow-node__badge lyflow-node__badge--mute" title="已静音 (Ctrl+M)">
            M
          </span>
        )}
        {/* 运行此节点（docs/node-run-plan.md U1 / 修订一 V3）：排在徽标之后，折叠了也在；缺失算子的节点没有 */}
        <NodeRunButton id={id} exec={exec} invalid={invalid.length > 0} />
        {state === 'running' && exec?.progress != null && (
          <span className="lyflow-node__progress" style={{ ['--p' as string]: exec.progress }} />
        )}
      </div>

      {!collapsed && (
        <div className="lyflow-node__body" style={{ ['--rows' as string]: rows }}>
          <div className="lyflow-node__col lyflow-node__col--in">
            {op.inputs.map((p, i) => (
              <PortHandle
                key={p.name}
                nodeId={id}
                port={p}
                side="input"
                index={i}
                anyType={anyType}
              />
            ))}
          </div>
          <div className="lyflow-node__col lyflow-node__col--out">
            {op.outputs.map((p, i) => (
              <PortHandle
                key={p.name}
                nodeId={id}
                port={p}
                side="output"
                index={i}
                anyType={anyType}
              />
            ))}
          </div>
        </div>
      )}

      {/* 编辑期诊断：第一条贴在节点上，全部在 title 里；参数上的红框在 Inspector。 */}
      {invalid.length > 0 && (
        <div
          className="lyflow-node__invalid"
          data-testid={`node-invalid-${id}`}
          data-codes={invalid.map((d) => d.code).join(',')}
          data-params={invalid.map((d) => d.paramPath ?? '').join(',')}
          title={invalid.map((d) => d.message).join('\n')}
        >
          <span className="lyflow-node__invalid-mark">!</span>
          <span className="lyflow-node__invalid-text">{invalid[0]!.message}</span>
          {invalid.length > 1 && (
            <span className="lyflow-node__invalid-more">+{invalid.length - 1}</span>
          )}
        </div>
      )}

      {/* 状态条：点数与耗时。没跑过时整行不渲染，节点保持原来的高度。 */}
      {state !== 'idle' && (
        <div className="lyflow-node__stats" data-testid={`node-stats-${id}`}>
          <span className={`lyflow-node__dot lyflow-node__dot--${state}`} />
          {state === 'skipped' && (
            <span
              className="lyflow-node__skip"
              data-testid={`node-skip-${id}`}
              data-outputs-available={outputsAvailable ? '1' : '0'}
              title={skipReason}
            >
              {skipLabel}
            </span>
          )}
          {readings.length > 0 ? (
            // 量测节点：写读数与判定，不写元素数（永远是「1」）
            <span className="lyflow-node__readings" data-testid={`node-readings-${id}`}>
              {readings.slice(0, MAX_NODE_READINGS).map((r) => (
                <span
                  key={r.port}
                  className="lyflow-node__reading"
                  data-port={r.port}
                  data-tone={r.tone ?? undefined}
                  title={r.title}
                >
                  <span className="lyflow-node__reading-value">{r.text}</span>
                  {r.verdict && (
                    <span className={`lyflow-insp-out__verdict lyflow-is-${r.verdict}`}>
                      {r.verdict}
                    </span>
                  )}
                </span>
              ))}
              {readings.length > MAX_NODE_READINGS && (
                <span
                  className="lyflow-node__reading-more"
                  title={readings
                    .slice(MAX_NODE_READINGS)
                    .map((r) => r.title)
                    .join('\n')}
                >
                  +{readings.length - MAX_NODE_READINGS}
                </span>
              )}
            </span>
          ) : (
            exec?.stats?.elementCount != null && (
              <span
                className="lyflow-node__count"
                title={
                  exec.stats.outputs?.[0]?.type === 'PointCloud'
                    ? `输出点数：${exec.stats.elementCount.toLocaleString('zh-CN')} 点`
                    : undefined
                }
              >
                {formatSize(exec.stats)}
              </span>
            )
          )}
          {exec?.children && (
            <span className="lyflow-node__count" data-testid={`node-children-${id}`}>
              {exec.children.finished}/{exec.children.total}
            </span>
          )}
          {exec?.durationMs != null && (
            <span className="lyflow-node__time">{formatDuration(exec.durationMs)}</span>
          )}
          {errorText && errorWho ? (
            <button
              type="button"
              className="lyflow-node__err lyflow-node__err--link nodrag"
              data-testid={`node-err-${id}`}
              title={`${errorWho}：${errorText} —— 点此打开到它`}
              onClick={(e) => {
                e.stopPropagation();
                revealError();
              }}
            >
              {errorWho}：{errorText}
            </button>
          ) : (
            errorText && (
              <span className="lyflow-node__err" title={errorText}>
                {errorText}
              </span>
            )
          )}
        </div>
      )}

      {/* 折叠时只显示标题与**已连线**的端口，其余收起来（交互清单 P1 #25）。
          端口本身必须还在，否则已有连线会掉。 */}
      {collapsed && (
        <div className="lyflow-node__collapsed" data-testid={`node-collapsed-${id}`}>
          {op.inputs.map((p) => (
            <Handle
              key={`in-${p.name}`}
              id={p.name}
              type="target"
              position={Position.Left}
              className="lyflow-node-port__handle lyflow-node-port__handle--collapsed"
            />
          ))}
          {op.outputs.map((p) => (
            <Handle
              key={`out-${p.name}`}
              id={p.name}
              type="source"
              position={Position.Right}
              className="lyflow-node-port__handle lyflow-node-port__handle--collapsed"
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** React Flow 每一帧都把拖动中的位置（positionAbsoluteX / Y）当 props 传进来，节点自己用不到它 —— 位置由外层的
 *  NodeWrapper 用 transform 摆。默认的浅比较让全选拖动时几百个节点每帧整个重渲；别的 props 照常比。 */
function sameNodeProps(a: NodeProps, b: NodeProps): boolean {
  const keys = Object.keys(a) as (keyof NodeProps)[];
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) {
    if (k === 'positionAbsoluteX' || k === 'positionAbsoluteY') continue;
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export const OperatorNode = memo(OperatorNodeImpl, sameNodeProps);
