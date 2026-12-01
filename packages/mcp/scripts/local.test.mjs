import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const launcher = path.join(path.dirname(fileURLToPath(import.meta.url)), 'local.mjs');
test('启动器入参不成立时明确失败且不污染 MCP 标准输出', () => {
  const cases = [
    ['缺失 CLI', ['--cli', path.join(import.meta.dirname, 'missing.exe')], /LyFlow CLI/],
    ['未知参数', ['--unknown'], /用法/],
  ];
  for (const [name, args, stderr] of cases) {
    const result = spawnSync(process.execPath, [launcher, ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, name);
    assert.equal(result.stdout, '', name);
    assert.match(result.stderr, stderr, name);
  }
});
