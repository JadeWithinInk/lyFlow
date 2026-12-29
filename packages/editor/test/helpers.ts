import { readFileSync } from 'node:fs';

import { setTransport } from '../src/transport/index.ts';
import type { RecipeRulesRequest, RecipeRulesResponse, Transport } from '../src/transport/types.ts';
import type { GraphDoc } from '../src/types/graph.ts';
import type { OperatorManifestBundle } from '../src/types/manifest.ts';

const root = new URL('../../../', import.meta.url);

/** 读仓库根目录下的 JSON 夹具；类型由调用方声明，夹具本身由 schema 测试校验。 */
export function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(new URL(rel, root), 'utf8')) as T;
}

export const readManifest = () =>
  readJson<OperatorManifestBundle>('schema/examples/manifest.example.json');

export const readExampleGraph = () =>
  readJson<GraphDoc>('schema/examples/graph.example.lyflow.json');

/** 假传输只实现用例碰到的口；方法签名受 Transport 约束，漏实现的口在调用处照常抛错。 */
export function installTransport<T extends Partial<Transport>>(fake: T): T {
  setTransport(fake as Transport);
  return fake;
}

export type RulesAnswer = RecipeRulesResponse[RecipeRulesRequest['op']];

/** 把不带泛型的「请求 → 回包」函数装成 Transport.recipeRules。 */
export const asRules = (answer: (req: RecipeRulesRequest) => Promise<RulesAnswer>) =>
  ((req: RecipeRulesRequest) => answer(req)) as Transport['recipeRules'];

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export function verifyCases(cases: [string, () => void, boolean?][], arrange?: () => void) {
  for (const [name, verify, fresh = true] of cases) {
    if (fresh) arrange?.();
    try {
      verify();
    } catch (error) {
      if (error instanceof Error) error.message = `${name}：${error.message}`;
      throw error;
    }
  }
}
