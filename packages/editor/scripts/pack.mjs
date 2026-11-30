import { mkdtemp, readFile, writeFile, cp, mkdir, rm, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = process.argv.indexOf('--pack-destination');
if (at < 0 || !process.argv[at + 1])
  throw new Error('Usage: node scripts/pack.mjs --pack-destination <directory>');
const destination = resolve(process.argv[at + 1]);
await mkdir(destination, { recursive: true });
const stage = await mkdtemp(join(tmpdir(), 'lyflow-editor-pack-'));
const shared = '@lyflow/visualization';
const contract = '@lyflow/contract';
try {
  const source = join(stage, 'src');
  await cp(join(root, 'src'), source, { recursive: true });
  const vendor = join(source, 'lib/visualization');
  await mkdir(vendor, { recursive: true });
  // 浏览器入口连同它经相对路径引用到的每个模块一起带走；缺一个，宿主的打包器就解析不了。
  const shipped = new Set();
  const queue = ['index.js'];
  while (queue.length > 0) {
    const name = queue.pop();
    if (shipped.has(name)) continue;
    shipped.add(name);
    const from = join(root, '../visualization', name);
    if (!existsSync(from)) throw new Error(`${shared} is missing ${name}`);
    await cp(from, join(vendor, name));
    const types = name.replace(/\.js$/, '.d.ts');
    if (existsSync(join(root, '../visualization', types)))
      await cp(join(root, '../visualization', types), join(vendor, types));
    const text = await readFile(from, 'utf8');
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      const target = relative(vendor, resolve(vendor, dirname(name), match[1])).replaceAll(
        '\\',
        '/',
      );
      if (target.startsWith('..'))
        throw new Error(`${name} imports outside ${shared}: ${match[1]}`);
      queue.push(target);
    }
  }
  // 契约类型只有 .d.ts，彼此以相对路径引用，整目录带走。
  const contractVendor = join(source, 'lib/contract');
  await mkdir(contractVendor, { recursive: true });
  for (const name of await readdir(join(root, '../contract'))) {
    if (name.endsWith('.d.ts'))
      await cp(join(root, '../contract', name), join(contractVendor, name));
  }
  // 发布包不带 workspace 依赖：每个源文件对共享包的引用都指到随包副本。
  const sources = [];
  for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts'))
      sources.push(join(entry.parentPath, entry.name));
  }
  for (const [name, entry] of [
    [shared, join(vendor, 'index.js')],
    [contract, join(contractVendor, 'index.js')],
  ]) {
    let rewritten = 0;
    for (const file of sources) {
      const text = await readFile(file, 'utf8');
      if (!text.includes(name)) continue;
      let target = relative(dirname(file), entry).replaceAll('\\', '/');
      if (!target.startsWith('.')) target = `./${target}`;
      const next = text.replaceAll(`'${name}'`, `'${target}'`);
      if (next.includes(name))
        throw new Error(`Unsupported reference to ${name} in ${relative(source, file)}`);
      await writeFile(file, next);
      rewritten += 1;
    }
    if (rewritten === 0) throw new Error(`No reference to ${name} found in the editor sources`);
  }
  for (const name of ['singletons.js', 'singletons.d.ts'])
    await cp(join(root, name), join(stage, name));
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  delete pkg.dependencies[shared];
  delete pkg.dependencies[contract];
  delete pkg.scripts;
  // 开发依赖用 catalog: 引用 workspace 的版本表，发布包里没有它，也不需要这些依赖。
  delete pkg.devDependencies;
  await writeFile(join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const args = ['pack', stage, '--pack-destination', destination, '--silent'];
  let executable = 'npm';
  if (process.platform === 'win32') {
    const npmCommands = spawnSync('where.exe', ['npm.cmd'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const candidates = [
      join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
      ...(npmCommands.stdout ?? '')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((p) => join(dirname(p), 'node_modules/npm/bin/npm-cli.js')),
    ];
    const cli = candidates.find(existsSync);
    if (!cli) throw new Error('Cannot locate npm-cli.js beside Node.js or npm.cmd');
    executable = process.execPath;
    args.unshift(cli);
  }
  const result = spawnSync(executable, args, { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm pack exited ${result.status}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
