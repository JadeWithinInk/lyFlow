// 定时备份（lib/autosave.ts）：存过盘的写 `<file>~`、没存过盘的写到传输层给的那一处；找回来、换上、删掉。
// 传输层是内存里的假实现 —— 真的 app data 目录、真的写盘在 e2e editor-core 的 suitePanels 里走一遍。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  askRestoreUntitled,
  autosaveTick,
  discardUntitledBackup,
  findUntitledBackup,
  openGraphFile,
  restoreUntitled,
  untitledBackupPath,
} from '../src/lib/autosave.ts';
import { browserDialogs, setDialogs } from '../src/lib/dialogs.ts';
import { registerModalHost, settleModal, useModalStore } from '../src/lib/modal.ts';
import { resolveUnsaved } from '../src/lib/unsaved.ts';
import { useGraphStore } from '../src/store/graph.ts';
import { useManifestStore } from '../src/store/manifest.ts';
import type { Transport } from '../src/transport/types.ts';
import type { GraphDoc } from '../src/types/graph.ts';
import { asRules, installTransport, readManifest } from './helpers.ts';

const manifest = readManifest();
const UNTITLED = 'C:/appdata/untitled.lyflow.json';

interface FakeOptions {
  untitled?: string | null;
  corrupt?: boolean;
  /** 有备份时它是不是比正文新。 */
  newer?: boolean;
  /** 正文读不出来时的报错；不给就读得出来。 */
  damaged?: string;
}

type ChoiceModal = Extract<
  NonNullable<ReturnType<typeof useModalStore.getState>['current']>,
  { kind: 'choice' }
>;
const choiceModal = () => useModalStore.getState().current as ChoiceModal | null;

/** 只实现备份那几个口；`untitled: null` 模拟没有那个口的传输（HTTP、静态快照）。 */
function fakeTransport({
  untitled = UNTITLED,
  corrupt = false,
  newer = true,
  damaged,
}: FakeOptions = {}) {
  const files = new Map<string, { doc: GraphDoc; at: number }>(); // `<path>~` → { doc, at }
  const recipeFiles = new Set<string>();
  let clock = 1_000;
  const fake = {
    async writeBackup(path: string, doc: GraphDoc) {
      files.set(`${path}~`, { doc: structuredClone(doc), at: clock++ });
    },
    async backupStatus(path: string) {
      const f = files.get(`${path}~`);
      return {
        exists: Boolean(f),
        newer: Boolean(f) && newer,
        backupModified: f?.at ?? null,
        fileModified: null,
      };
    },
    async readBackup(path: string) {
      const f = files.get(`${path}~`);
      if (!f || corrupt) throw new Error('读不出来');
      return { doc: structuredClone(f.doc) };
    },
    async discardBackup(path: string) {
      files.delete(`${path}~`);
    },
    async loadGraph() {
      if (damaged) throw new Error(damaged);
      return { doc: { schemaVersion: 1, id: 'saved', name: '正文', nodes: [], edges: [] } };
    },
    recipeRules: asRules(async (req) => {
      assert.ok(req.op === 'dir');
      return req.graphPath.replace(/\.lyflow\.json$/, '.recipes');
    }),
    async deleteRecipeFile(path: string) {
      recipeFiles.delete(path);
    },
    ...(untitled ? { untitledBackupPath: async () => untitled } : {}),
  } satisfies Partial<Transport>;
  installTransport(fake);
  return { ...fake, files, recipeFiles };
}

const g = () => useGraphStore.getState();

function fresh(transportOpts?: FakeOptions) {
  const t = fakeTransport(transportOpts);
  useManifestStore.getState().replaceBundle(structuredClone(manifest), 1);
  g().newDoc();
  return t;
}

test('未命名备份：未保存/已保存写入条件、恢复后的未保存保护、撤销与清理；无接口、损坏内容与空图都不能恢复', async () => {
  const t = fresh();
  await autosaveTick();
  assert.equal(t.files.size, 0, '空白新图不备份');
  g().addNode('filter.voxel_grid', { x: 0, y: 0 });
  await autosaveTick();
  assert.deepEqual(
    [...t.files].map(([path, entry]) => [path, entry.doc.nodes.length]),
    [[`${UNTITLED}~`, 1]],
    '非空未保存图写入传输层给出的路径',
  );

  g().newDoc();
  const backup = await findUntitledBackup();
  assert.deepEqual(
    [backup?.path, backup?.loaded.doc.nodes.length, backup?.savedAt],
    [UNTITLED, 1, t.files.get(`${UNTITLED}~`)!.at],
    '重新打开后找到备份及时间',
  );
  restoreUntitled(backup!);
  assert.deepEqual(
    [g().doc.nodes.length, g().filePath, g().dirty, g().savedDoc],
    [1, null, true, null],
    '恢复内容没有保存点，关闭前仍需确认',
  );
  g().addNode('filter.voxel_grid', { x: 300, y: 0 });
  g().undo();
  assert.equal(g().dirty, true, '恢复后改动再撤销也不能变成已保存');
  await discardUntitledBackup();
  assert.deepEqual([t.files.size, await findUntitledBackup()], [0, null], '丢弃后不会再次发现备份');

  g().markSaved('g.lyflow.json');
  await autosaveTick();
  assert.deepEqual([g().dirty, t.files.size], [false, 0], '已保存且未改动不写备份');
  g().addNode('filter.voxel_grid', { x: 300, y: 0 });
  await autosaveTick();
  assert.deepEqual([...t.files.keys()], ['g.lyflow.json~'], '已保存文档的备份不写进未命名路径');
  g().markSaved('g.lyflow.json');
  g().markUnsaved();
  assert.deepEqual(
    [g().dirty, g().filePath],
    [true, 'g.lyflow.json'],
    '从文件备份恢复时保留文件路径并标为未保存',
  );

  const cases: [string, FakeOptions, boolean][] = [
    ['HTTP/静态快照没有未命名备份接口', { untitled: null }, false],
    ['备份读坏后清理，避免反复提示', { corrupt: true }, false],
    ['空图备份清理', {}, true],
  ];
  for (const [name, options, empty] of cases) {
    const neg = fresh(options);
    if (empty) await neg.writeBackup(UNTITLED, { schemaVersion: 1, id: 'x', nodes: [], edges: [] });
    else {
      g().addNode('filter.voxel_grid', { x: 0, y: 0 });
      await autosaveTick();
    }
    if (options.untitled === null) assert.equal(await untitledBackupPath(), null, name);
    else assert.equal(neg.files.size, 1, `${name}：已有待检查备份`);
    assert.deepEqual([await findUntitledBackup(), neg.files.size], [null, 0], name);
  }
});

test('打开有备份的图：正文读成功才删图与配方的备份；读不出来就留着，并问要不要从备份打开', async () => {
  const P = 'C:/w/点2.lyflow.json';
  const RECIPES = 'C:/w/点2.recipes/autosave~.json';
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const NEWER = ['restore', 'discard', 'cancel'];
  const UNREADABLE = ['restore', 'cancel'];
  const damaged = `${P} 不是合法的 GraphDoc`;
  const unhost = registerModalHost();
  try {
    const cases: [string, FakeOptions, [string[], string | null][], string | null, boolean][] = [
      // [说明, 传输, 依次问的选项与点了哪个（null = Esc）, 期望打开哪份（null = 不开）, 期望备份还在]
      ['恢复备份', {}, [[NEWER, 'restore']], '备份', true],
      ['丢弃备份，打开上次保存的', {}, [[NEWER, 'discard']], '正文', false],
      ['取消', {}, [[NEWER, 'cancel']], null, true],
      ['Esc', {}, [[NEWER, null]], null, true],
      ['备份不比正文新：不问，直接开正文', { newer: false }, [], '正文', false],
      [
        '备份不比正文新、正文读不出来，改从备份打开',
        { newer: false, damaged },
        [[UNREADABLE, 'restore']],
        '备份',
        true,
      ],
      [
        '备份不比正文新、正文读不出来，取消',
        { newer: false, damaged },
        [[UNREADABLE, 'cancel']],
        null,
        true,
      ],
      [
        '选了丢弃、正文却读不出来，改从备份打开',
        { damaged },
        [
          [NEWER, 'discard'],
          [UNREADABLE, 'restore'],
        ],
        '备份',
        true,
      ],
    ];
    for (const [name, options, asks, want, kept] of cases) {
      const t = fresh(options);
      await t.writeBackup(P, { ...g().doc, name: '备份' });
      t.recipeFiles.add(RECIPES);
      const pending = openGraphFile(P);
      for (const [ids, choice] of asks) {
        await tick();
        const modal = choiceModal();
        assert.deepEqual(
          modal?.choices.map((c) => c.id),
          ids,
          `${name}：恢复排第一（默认拿焦点）`,
        );
        assert.match(
          modal?.message ?? '',
          ids === NEWER
            ? /^点2\.lyflow\.json 有一份比上次保存更新的自动备份（备份于 .+，文件上次保存于 不详）/
            : /^点2\.lyflow\.json 读取失败：.+不是合法的 GraphDoc。.*自动备份还在（备份于 .+），可以从备份打开/,
          name,
        );
        settleModal(choice);
      }
      const opened = await pending;
      assert.deepEqual(
        [opened?.loaded.doc.name ?? null, opened?.restored ?? false],
        [want, want === '备份'],
        name,
      );
      assert.deepEqual(
        [t.files.has(`${P}~`), t.recipeFiles.has(RECIPES)],
        [kept, kept],
        `${name}：图与配方的备份`,
      );
      assert.equal(useModalStore.getState().current, null, name);
    }
    fresh({ damaged });
    await assert.rejects(openGraphFile(P), { message: damaged }, '没有备份：不问，照原样报错');

    // 开 app 时没存过盘的那张：同样三选一，取消就是先留着
    const untitled = askRestoreUntitled({
      path: UNTITLED,
      loaded: { doc: g().doc },
      savedAt: null,
    });
    assert.match(useModalStore.getState().current?.message ?? '', /要恢复吗？选「取消」备份先留着/);
    settleModal(null);
    assert.equal(await untitled, 'cancel');
  } finally {
    unhost();
    settleModal(null);
  }

  // 编辑器整个卸掉了（没挂对话框）：退回原生的是 / 否。备份更新时否 = 丢弃；正文读不出来时否 = 不打开、备份留着
  setDialogs({ ...browserDialogs, confirmRestore: async () => false });
  try {
    for (const [options, want, kept] of [
      [{}, '正文', false],
      [{ damaged }, null, true],
    ] as const) {
      const t = fresh(options);
      await t.writeBackup(P, g().doc);
      const opened = await openGraphFile(P);
      assert.deepEqual([opened?.loaded.doc.name ?? null, t.files.has(`${P}~`)], [want, kept]);
    }
  } finally {
    setDialogs(undefined);
  }
});

test('有没存的改动时问「保存 / 不保存 / 取消」：存成了或不保存才接着做；另存为取消了等于取消', async () => {
  fresh();
  try {
    const cases: [string, string | null, boolean, boolean, boolean][] = [
      // [说明, 点了哪个（null = Esc）, 保存的结果, 期望能接着做, 期望调了保存]
      ['保存、存成了', 'save', true, true, true],
      ['保存、另存为对话框取消了（或写盘出错）', 'save', false, false, true],
      ['不保存', 'discard', true, true, false],
      ['取消', 'cancel', true, false, false],
      ['Esc', null, true, false, false],
    ];
    for (const [name, choice, saved, want, wantSave] of cases) {
      useGraphStore.setState({ dirty: true });
      let calls = 0;
      const pending = resolveUnsaved('新建', async () => {
        calls += 1;
        return saved;
      });
      const modal = choiceModal();
      assert.deepEqual(
        modal?.choices.map((c) => c.id),
        ['save', 'discard', 'cancel'],
        `${name}：保存排第一（默认拿焦点）`,
      );
      assert.match(modal?.message ?? '', /这张图有改动还没保存。新建之前/, name);
      settleModal(choice);
      assert.deepEqual([await pending, calls === 1], [want, wantSave], name);
    }
    useGraphStore.setState({ dirty: false });
    assert.equal(
      await resolveUnsaved('新建', async () => assert.fail('没有改动不该存')),
      true,
      '没有改动：不问、直接接着做',
    );
    assert.equal(useModalStore.getState().current, null);
  } finally {
    settleModal(null);
    useGraphStore.setState({ dirty: false });
  }
});
