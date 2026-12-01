import React from 'react';
import ReactDOM from 'react-dom/client';

// 设计系统由宿主引入一次，排在编辑器样式之前（编辑器不重复加载，宿主改过的 token 才不会被盖掉）
import 'qing-steel/tokens.css';
import 'qing-steel/components.css';
import { LyFlowEditor, TauriTransport, StaticTransport, type Transport } from '@lyflow/editor';

import { installBrowserGuard } from './browserGuard';
import { installCloseGuard } from './closeGuard';
import { installDevBridge } from './devbridge';
import { DesktopEditor } from './DesktopEditor';
import { tauriDialogs } from './dialogs';
import { installWindowTitle } from './title';

import './shell.css';

const root = document.getElementById('root');
if (!root) throw new Error('找不到 #root');

function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const transport: Transport = inTauri() ? new TauriTransport() : new StaticTransport();

// 验收脚本（scripts/e2e）用的窗口桥。装在渲染之前，
// 免得脚本连上来时 store 的订阅还没建立、错过最早的几次状态变迁。
installDevBridge(transport);
installWindowTitle();
const closeReady = installCloseGuard();
// 桌面壳里挡掉 WebView2 自己的刷新键与右键菜单（browserGuard.ts）；浏览器里不装
if (inTauri()) installBrowserGuard(window, { dev: import.meta.env.DEV });

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    {inTauri() ? (
      <DesktopEditor transport={transport} closeReady={closeReady} />
    ) : (
      <LyFlowEditor transport={transport} dialogs={tauriDialogs} />
    )}
  </React.StrictMode>,
);
