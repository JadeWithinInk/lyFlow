import pkg from './package.json' with { type: 'json' };

// 宿主与编辑器必须共用同一份实例的依赖：就是编辑器声明的 peerDependencies。
// @tauri-apps/api 只是 IPC 封装，不参与打包结果的去重检查。
export const SINGLETONS = Object.keys(pkg.peerDependencies).filter(
  (name) => name !== '@tauri-apps/api',
);
