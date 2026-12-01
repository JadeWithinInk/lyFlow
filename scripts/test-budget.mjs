import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const UNIT_LIMIT = 280;
const E2E_LIMIT = 300;

const layers = [
  { name: 'Rust', unit: true, file: /\.rs$/, case: /^\s*#\[(tokio::)?test\]/gm },
  {
    name: 'TS/JS',
    unit: true,
    file: /\.test\.(ts|mjs|js)$/,
    case: /^\s*(test|it)(\.skip|\.only|\.todo)?\(/gm,
  },
  { name: 'Python', unit: true, file: /(^|\/)test_[^/]*\.py$/, case: /^\s*def test_/gm },
  { name: 'e2e', unit: false, file: /^scripts\/e2e\/[^/]+\.mjs$/, case: /\.(ok|eq|fail)\(/g },
];

const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);

const totals = new Map(layers.map((l) => [l.name, 0]));
for (const f of files) {
  const layer = layers.find((l) => l.file.test(f));
  if (!layer) continue;
  let text;
  try {
    text = readFileSync(f, 'utf8');
  } catch {
    continue;
  }
  totals.set(layer.name, totals.get(layer.name) + (text.match(layer.case)?.length ?? 0));
}

const units = layers.filter((l) => l.unit).reduce((n, l) => n + totals.get(l.name), 0);
const e2e = totals.get('e2e');
for (const l of layers) console.log(`${l.name.padEnd(8)} ${totals.get(l.name)}`);
console.log(`测试单元 ${units} / ${UNIT_LIMIT}，e2e 断言 ${e2e} / ${E2E_LIMIT}`);

const over = [];
if (units > UNIT_LIMIT) over.push(`测试单元 ${units} 超过上限 ${UNIT_LIMIT}`);
if (e2e > E2E_LIMIT) over.push(`e2e 断言 ${e2e} 超过上限 ${E2E_LIMIT}`);
if (over.length) {
  console.error(`${over.join('；')}。合并或删除已有测试后再加新的。`);
  process.exit(1);
}
