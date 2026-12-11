// 验收脚手架：起 app、连 CDP、记断言、收尾。见 ./README.md。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Cdp, waitForTarget } from './cdp.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CDP_PORT = Number(process.env.LYFLOW_CDP_PORT ?? 9222);

// ---------------------------------------------------------------- 断言记录

export class Report {
  #rows = [];
  #section = '';

  section(name) {
    this.#section = name;
    console.log(`\n── ${name}`);
  }

  ok(name, condition, detail = '') {
    const pass = Boolean(condition);
    this.#rows.push({ section: this.#section, name, pass, detail });
    const mark = pass ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
    console.log(`  ${mark} ${name}${detail && !pass ? `\n      ${detail}` : ''}`);
    return pass;
  }

  eq(name, actual, expected) {
    const pass = JSON.stringify(actual) === JSON.stringify(expected);
    return this.ok(name, pass, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }

  fail(name, detail) {
    return this.ok(name, false, detail);
  }

  get passed() {
    return this.#rows.filter((r) => r.pass).length;
  }
  get total() {
    return this.#rows.length;
  }
  get failures() {
    return this.#rows.filter((r) => !r.pass);
  }

  summary() {
    console.log(
      `\n${this.passed}/${this.total} 项通过` +
        (this.failures.length
          ? `，\x1b[31m${this.failures.length} 项失败\x1b[0m`
          : '，\x1b[32m全绿\x1b[0m'),
    );
    for (const f of this.failures) {
      console.log(`  \x1b[31m✗\x1b[0m [${f.section}] ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
    }
  }
}

// ------------------------------------------------------------------ 起 app

/** 把 `tauri build` 的产物复刻成一个**干净目录**里的安装结果：exe + 同目录的全部
 * DLL。验的是「DLL 随包 + 从 exe 同目录加载」，不等于干净机器 —— 见 ./README.md。 */
export function stagePackagedApp() {
  const release = process.env.LYFLOW_E2E_BIN_DIR ?? path.join(ROOT, 'target', 'release');
  // 桌面壳叫 lyflow-app.exe：包名那个 bin 名让给了 CLI（ADR-0012）
  const exe = path.join(release, 'lyflow-app.exe');
  if (!fs.existsSync(exe)) {
    throw new Error(`找不到 ${exe} —— 先跑 \`pnpm tauri build\``);
  }
  // DLL 取安装包实际打进去的那一份（tauri.conf.json 的 bundle.resources，bridge/build.rs 的 stage_bundle_core），
  // 不取 target/release/ 里的：那里几个构建脚本（app、CLI）都往里拷，谁后拷谁说了算
  const bundled = path.join(ROOT, 'target', 'bundle-core');
  if (!fs.existsSync(bundled)) {
    throw new Error(`找不到 ${bundled} —— 先跑 \`pnpm tauri build\``);
  }
  const dir = path.join(os.tmpdir(), `lyflow 安装目录 ${process.pid}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // CLI 也拷进去：无 GUI 机器上的验收跑的就是这一份
  for (const name of ['lyflow-app.exe', 'lyflow.exe']) {
    if (fs.existsSync(path.join(release, name)))
      fs.copyFileSync(path.join(release, name), path.join(dir, name));
  }
  let dlls = 0;
  for (const name of fs.readdirSync(bundled)) {
    if (!name.toLowerCase().endsWith('.dll')) continue;
    fs.copyFileSync(path.join(bundled, name), path.join(dir, name));
    dlls += 1;
  }
  for (const sub of ['python', 'flow-examples'])
    fs.cpSync(path.join(bundled, sub), path.join(dir, sub), { recursive: true });
  return { dir, exe: path.join(dir, 'lyflow-app.exe'), cli: path.join(dir, 'lyflow.exe'), dlls };
}

/** 没存过盘的图的自动备份（packages/editor/src/lib/autosave.ts）在 app data 里。自己起 app 时 app data 是这次运行
 *  专用的临时目录（LYFLOW_APP_DATA_DIR），launchApp 起来后把这里改成它里面的路径；LYFLOW_E2E_ATTACH 连的是已开着的实例，
 *  按它自己的 app data 算（设了 LYFLOW_APP_DATA_DIR 用它，否则是系统默认位置）。 */
export let UNTITLED_BACKUP = path.join(
  process.env.LYFLOW_APP_DATA_DIR ??
    path.join(process.env.APPDATA ?? os.homedir(), 'com.lyflow.app'),
  'untitled.lyflow.json~',
);

function portAnswers(port) {
  return Promise.all(
    ['127.0.0.1', '::1'].map(
      (host) =>
        new Promise((resolve) => {
          const socket = net.connect({ host, port });
          socket.once('connect', () => {
            socket.destroy();
            resolve(true);
          });
          socket.once('error', () => resolve(false));
        }),
    ),
  ).then((hits) => hits.some(Boolean));
}

/** 监听这个端口的进程与它的父进程（WebView2 的端口挂在 msedgewebview2.exe 上，父进程才是哪个 app）。 */
function portOwner(port) {
  if (process.platform !== 'win32') return '';
  try {
    const pids = new Set(
      execFileSync('netstat', ['-ano'], { encoding: 'utf8' })
        .split(/\r?\n/)
        .filter((line) => /LISTENING/.test(line) && new RegExp(`:${port}\\s`).test(line))
        .map((line) => line.trim().split(/\s+/).at(-1)),
    );
    if (pids.size === 0) return '';
    const script =
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
      [...pids]
        .map(
          (id) =>
            `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(id)}'; ` +
            `$q = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)"; ` +
            '"$($p.ProcessId)`t$($p.ExecutablePath)`t$($q.ProcessId)`t$($q.ExecutablePath)"',
        )
        .join('; ');
    return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const [pid, exe, parent, parentExe] = line.split('\t');
        return `PID ${pid} ${exe}，父进程 PID ${parent} ${parentExe}`;
      })
      .join('\n');
  } catch {
    return '';
  }
}

/** 新起的 app 绑不上已被占的 CDP 端口，脚本会连到占着端口的那个实例上（多半是上次中断留下的 app，
 *  页面在新的 Vite 起来后整页重载），表现为运行等不到结束。Vite 端口被占时 tauri dev 会直接退出。
 *  两种情况都在起 app 之前报出来。 */
export async function assertPortsFree(ports) {
  for (const { port, what } of ports) {
    if (!(await portAnswers(port))) continue;
    const owner = portOwner(port);
    throw new Error(
      `${what}端口 ${port} 已被占用${owner ? `：\n  ${owner.split('\n').join('\n  ')}` : ''}\n` +
        '多半是上次中断的验收留下的 lyflow-app / Vite，或另一个 worktree 正在跑 e2e。' +
        '是自己留下的就结束它；CDP 端口可用 LYFLOW_CDP_PORT 换一个，Vite 端口可用 LYFLOW_VITE_PORT 换一个；有意连已开着的实例用 LYFLOW_E2E_ATTACH=1。',
    );
  }
}

function devUrlPort() {
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge', 'tauri.conf.json'), 'utf8'));
  return Number(new URL(conf.build.devUrl).port);
}

/** dev 模式的 Vite 端口：LYFLOW_VITE_PORT，不设就是 tauri.conf.json 的 devUrl（5173）。 */
function vitePort() {
  return Number(process.env.LYFLOW_VITE_PORT ?? devUrlPort());
}

/** 端口与 tauri.conf.json 不同时，写一份只覆盖 devUrl 与 Vite 启动命令的配置给 `tauri dev --config`，
 *  不改仓库里的 tauri.conf.json 和 vite.config.ts（Vite 的 --port 优先于配置里的 server.port，strictPort 仍然生效）。 */
function writeDevPortConfig(dir, port) {
  const file = path.join(dir, 'tauri.dev-port.conf.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      build: {
        devUrl: `http://localhost:${port}`,
        beforeDevCommand: `pnpm --filter lyflow-app dev --port ${port}`,
      },
    }),
  );
  return file;
}

/** 启动 app 并连上它的 WebView2。三种模式（默认 `tauri dev` / `packagedExe` /
 * `LYFLOW_E2E_ATTACH`）与那条 WebView2 注入口的用法见 ./README.md。 */
export async function launchApp({ verbose = false, packagedExe = null } = {}) {
  const attach = process.env.LYFLOW_E2E_ATTACH === '1';
  let child = null;
  let killing = false;
  // 每次一个新的 WebView2 数据目录：编辑器把没存盘的工作区备份在 IndexedDB 里，被强杀的上一次运行留下的那份
  // 会让下一次一开 app 就弹「恢复工作区？」，F5 被模态框挡住，运行一直不开始。也不碰开发者自己的那份备份
  let webviewData = null;
  // 每次一个新的 app data 目录（LYFLOW_APP_DATA_DIR）：库目录设置、Python 设置、最近文件与未存盘图的自动备份都在里面。
  // 设在本进程的环境里，起的 app 与验收脚本自己拉起的 CLI 都继承它，不碰开发者自己的 %APPDATA%\com.lyflow.app，
  // 多个 worktree 同时跑也不会互相踩
  let appData = null;
  const port = vitePort();
  if (!attach) {
    await assertPortsFree([
      { port: CDP_PORT, what: 'CDP ' },
      ...(packagedExe
        ? []
        : [{ port, what: 'Vite（LYFLOW_VITE_PORT，默认取 tauri.conf.json 的 devUrl）' }]),
    ]);
    webviewData = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-e2e-webview2-'));
    appData = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-e2e-appdata-'));
    process.env.LYFLOW_APP_DATA_DIR = appData;
    UNTITLED_BACKUP = path.join(appData, 'untitled.lyflow.json~');
    console.log(`app data 目录：${appData}`);
  }

  if (packagedExe && !attach) {
    console.log(`启动已打包的 ${packagedExe}（CDP 端口 ${CDP_PORT}）`);
    child = spawn(packagedExe, [], {
      cwd: path.dirname(packagedExe),
      env: {
        ...process.env,
        WEBVIEW2_USER_DATA_FOLDER: webviewData,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT} --remote-allow-origins=*`,
        // 测试算子（test.param_showcase）只在这个变量为 1 时注册进 core
        LYFLOW_TEST_OPS: '1',
      },
      stdio: verbose ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (c) => verbose || process.stdout.write(c));
    child.stderr?.on('data', (c) => process.stderr.write(c));
  } else if (!attach) {
    console.log(
      `启动 tauri dev（CDP 端口 ${CDP_PORT}，Vite 端口 ${port}）…首次运行要编 Rust，请耐心`,
    );
    const portConfig = port === devUrlPort() ? [] : ['--config', writeDevPortConfig(appData, port)];
    child = spawn('pnpm', ['tauri', 'dev', ...portConfig.map((a) => JSON.stringify(a))], {
      cwd: ROOT,
      shell: true,
      env: {
        ...process.env,
        WEBVIEW2_USER_DATA_FOLDER: webviewData,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT} --remote-allow-origins=*`,
        // 测试算子（test.param_showcase）只在这个变量为 1 时注册进 core
        LYFLOW_TEST_OPS: '1',
        // 调试构建只在设了它时开热重载（bridge/src/core_ffi.rs 的 watch_source），m3 的热重载分组验的就是这一套
        LYFLOW_WATCH_DLL:
          process.env.LYFLOW_WATCH_DLL ??
          path.join(
            process.env.LYFLOW_NATIVE_SDK ?? path.join(ROOT, 'build', 'native-sdk'),
            'bin',
            'lyflow_core.dll',
          ),
      },
      stdio: verbose ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    if (!verbose) {
      // 不吞掉输出：编译错误、core 自检失败都在这里，静默是最坏的选择。
      // 但只在真的出问题时才打印，正常路径下几百行 cargo 输出没有信息量。
      const tail = [];
      const keep = (chunk) => {
        tail.push(chunk.toString());
        if (tail.length > 60) tail.shift();
      };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
      child.on('exit', (code) => {
        // 收尾时是我们自己 taskkill 的，非零退出码在那里没有信息量
        if (!killing && code !== 0 && code !== null) {
          console.error(`\ntauri dev 退出（code ${code}），最后的输出：\n${tail.join('')}`);
        }
      });
    }
  } else {
    console.log('LYFLOW_E2E_ATTACH=1：连到已经开着的实例');
  }

  const target = await waitForTarget(CDP_PORT, {
    timeoutMs: attach ? 15_000 : 15 * 60_000,
    // Tauri 的 WebView2 里还会有 devtools 之类的 target，认页面 URL
    match: (t) =>
      (t.url ?? '').includes(`localhost:${port}`) ||
      /tauri\.localhost|index\.html/.test(t.url ?? ''),
  });
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Console.enable').catch(() => {});

  // 收集控制台报错。「跑完没有红字」本身就是一条验收项。
  const consoleErrors = [];
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    consoleErrors.push(
      p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? '',
    );
  });

  // 等 React 挂载并装好窗口桥
  await cdp.waitFor('window.__lyflow !== undefined', {
    timeoutMs: 60_000,
    what: 'window.__lyflow（devbridge 没装上？）',
  });
  await cdp.waitFor("window.__lyflow.stores.manifest.getState().status === 'ready'", {
    timeoutMs: 60_000,
    what: 'manifest 加载完成',
  });

  return {
    cdp,
    consoleErrors,
    async close() {
      cdp.close();
      killing = true;
      if (child) {
        // tauri dev 会拉起 vite 和真正的 exe，光 kill 父进程会留下孤儿。
        await killTree(child);
      }
      for (const dir of [webviewData, appData]) {
        if (!dir) continue;
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          console.log(`（没能删掉 ${dir}，手动清理即可）`);
        }
      }
    },
  };
}

// ------------------------------------------------------------ 进程与浏览器

/** 连同子进程一起结束，返回的 Promise 在 taskkill 返回（整棵树已终止）后落定。
 *  tauri dev、vite、浏览器都会再拉起子进程，光 kill 父进程会留下孤儿；Windows 上靠 taskkill /T。 */
export function killTree(child) {
  if (process.platform !== 'win32') {
    child.kill('SIGTERM');
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    }).once('exit', resolve);
  });
}

const BROWSERS = [
  `${process.env['ProgramFiles']}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env['ProgramFiles']}\\Microsoft\\Edge\\Application\\msedge.exe`,
];

/** 系统装的 Chrome 或 Edge。`LYFLOW_E2E_BROWSER` 指到可执行文件时直接用它。 */
export function findBrowser() {
  if (process.env.LYFLOW_E2E_BROWSER) return process.env.LYFLOW_E2E_BROWSER;
  for (const exe of BROWSERS) {
    if (exe && fs.existsSync(exe)) return exe;
  }
  throw new Error('找不到 Chrome 或 Edge。装一个，或用 LYFLOW_E2E_BROWSER 指到浏览器可执行文件。');
}

// -------------------------------------------------------------- 临时工作区

/** 建一个名字里带中文和空格的临时目录，验收中文路径用。 */
export function makeChineseWorkspace() {
  const dir = path.join(os.tmpdir(), `lyflow 验收 中文目录 ${process.pid}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
