// 「保存到库」：默认 id、覆盖同 id 的库算子之前问一句，以及写库文件、换上新 manifest。

import { askChoice } from './modal';
import { transport } from '../transport';
import type { LibraryMeta, LibraryStatus } from '../transport/types';
import { LIBRARY_OP_PREFIX } from '../types/graph';
import { useGraphStore } from '../store/graph';
import { useManifestStore } from '../store/manifest';

/** 默认的库算子 id。名字里有中文就留空让用户填：换成下划线的话「找圆」「定位」都是 `_`，每张图的「子图 1」都是 `_1`。 */
export function defaultLibraryId(name: string): string {
  if (/[^ -~]/.test(name)) return '';
  return name.replace(/[^\w.-]+/g, '_');
}

/** 存成库算子。库里已有同 id 的先问要不要覆盖；返回 null = 选了不覆盖，什么都没写。 */
export async function saveSubgraphToLibrary(
  subgraphId: string,
  meta: LibraryMeta,
): Promise<LibraryStatus | null> {
  const doc = useGraphStore.getState().doc;
  const opId = `${LIBRARY_OP_PREFIX}${meta.id}`;
  const existing = useManifestStore.getState().operatorsById.get(opId);
  if (existing) {
    const choice = await askChoice({
      title: '覆盖库里的算子？',
      message:
        `库里已经有 ${opId}（「${existing.label}」，在 ${existing.category} 下）。覆盖之后，` +
        `用到它的图下次运行都改用现在这个子图，原来的定义不能撤销找回。`,
      choices: [
        { id: 'overwrite', label: '覆盖', tone: 'danger' },
        { id: 'cancel', label: '取消' },
      ],
    });
    if (choice !== 'overwrite') return null;
  }
  const status = await transport.saveAsLibrary(doc, subgraphId, meta);
  const refreshed = await transport.refreshLibrary();
  useManifestStore.getState().replaceBundle(refreshed.manifest, 0);
  return status;
}
