// 文件对话框由宿主注入：Tauri 壳给原生对话框，浏览器宿主给自己的实现。
// 编辑器包本身不认识 @tauri-apps/plugin-dialog。

export class NoDialogError extends Error {
  constructor() {
    super('当前宿主没有提供文件对话框');
  }
}

export interface PathPickRequest {
  mode: 'open' | 'save' | 'dir';
  filters?: { name: string; extensions: string[] }[];
  defaultPath?: string;
}

export interface EditorDialogs {
  /** 参数表单的「浏览…」、3D / 查看器导出 PNG、库目录的「浏览…」用（桌面壳给的是原生对话框，2026-10-04 起）。
   *  没有它的宿主：路径只能手填或粘（「浏览…」不摆），导出退回浏览器下载。 */
  pickPath?: ((request: PathPickRequest) => Promise<string | null>) | undefined;
  /** 返回 null 表示用户取消。 */
  pickOpenPath(): Promise<string | null>;
  pickSavePath(suggested: string): Promise<string | null>;
  /** 备份比正文新、或者正文读不出来而备份还在时问一句。返回 true 表示用户要从备份恢复。平时那一问是编辑器自己画的
   *  （lib/autosave 的 openGraphFile），这个只在编辑器整个卸掉、画不出对话框时才用。 */
  confirmRestore(path: string, message: string): Promise<boolean>;
  /** 可选：配方的导入（open）与导出（save）选文件（param-recipe P3.6）。不给就退回 pickPath，
   *  再没有就在编辑器里让人输一个路径。suggested 是导出时建议的文件名。 */
  pickRecipePath?:
    ((mode: 'open' | 'save', suggested?: string) => Promise<string | null>) | undefined;
}

export const browserDialogs: EditorDialogs = {
  async pickOpenPath() {
    throw new NoDialogError();
  },
  async pickSavePath() {
    throw new NoDialogError();
  },
  async confirmRestore(_path, message) {
    return window.confirm(message);
  },
};

let current: EditorDialogs = browserDialogs;

export function setDialogs(next: EditorDialogs | undefined): void {
  current = next ?? browserDialogs;
}

export function dialogs(): EditorDialogs {
  return current;
}
