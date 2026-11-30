import type { SliceContext } from './context';
import type { GraphState } from './types';

export function createOutputSlice(kit: SliceContext) {
  const { get, transact, locked } = kit;
  return {
    markGraphOutput(ref, name) {
      if (locked()) return '';
      const { doc } = get();
      const existing = doc.outputs ?? {};
      // 同一个端口已经标过就复用原来的名字，右键两次不会冒出两条
      const already = Object.entries(existing).find(
        ([, o]) => o.node === ref.node && o.port === ref.port,
      );
      if (already) return already[0];
      const base = name ?? ref.port;
      let final = base;
      for (let i = 2; existing[final] !== undefined; i += 1) final = `${base}_${i}`;
      transact(`标为输出 ${final}`, (d) => {
        d.outputs = { ...(d.outputs ?? {}), [final]: { node: ref.node, port: ref.port } };
      });
      return final;
    },

    removeGraphOutput(name) {
      if (locked() || get().doc.outputs?.[name] === undefined) return;
      transact(`取消输出 ${name}`, (d) => {
        const next = { ...(d.outputs ?? {}) };
        delete next[name];
        d.outputs = next;
      });
    },
  } satisfies Partial<GraphState>;
}
