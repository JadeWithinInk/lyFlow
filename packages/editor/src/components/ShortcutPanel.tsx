// `?` 快捷键面板。整张表从 lib/keymap.ts 生成（E7）——
// 手抄一份说明必然和实际按键漂移，而用户只会相信面板上写的那个。

import { keyLabel, groupedShortcuts, MOUSE_GESTURES, SCOPE_LABEL } from '../lib/keymap';
import { useUiStore } from '../store/ui';

export function ShortcutPanel() {
  const open = useUiStore((s) => s.helpOpen);
  const setOpen = useUiStore((s) => s.setHelpOpen);
  if (!open) return null;

  return (
    <div
      className="qs-scrim lyflow-sheet"
      data-testid="shortcut-panel"
      onClick={() => setOpen(false)}
    >
      <div className="qs-dialog lyflow-sheet__box" onClick={(e) => e.stopPropagation()}>
        <header className="hd lyflow-sheet__head">
          <h2>快捷键</h2>
          <button
            type="button"
            className="qs-btn sm text"
            data-testid="shortcut-close"
            onClick={() => setOpen(false)}
          >
            关闭
          </button>
        </header>
        <div className="bd lyflow-sheet__body">
          {groupedShortcuts().map((g) => (
            <section key={g.group} className="lyflow-sheet__group">
              <h3>{g.group}</h3>
              <ul>
                {g.items.map((s) => (
                  <li key={s.id} data-testid={`shortcut-${s.id}`}>
                    <span className="lyflow-sheet__label">{s.label}</span>
                    <span className="lyflow-sheet__scope">{SCOPE_LABEL[s.scope]}</span>
                    <span className="lyflow-sheet__keys">
                      {s.keys.map((k) => (
                        <kbd key={k}>{keyLabel(k)}</kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {/* 鼠标的用法：按键之外的那一半（右键拖平移、松在节点身上接线、预览里双击设转心……）不写出来没人知道 */}
          {MOUSE_GESTURES.map((g) => (
            <section
              key={g.area}
              className="lyflow-sheet__group"
              data-testid={`mouse-gestures-${g.area}`}
            >
              <h3>鼠标 · {g.area}</h3>
              <ul>
                {g.items.map((m) => (
                  <li key={m.gesture}>
                    <span className="lyflow-sheet__label">{m.does}</span>
                    <span className="lyflow-sheet__keys">
                      <kbd>{m.gesture}</kbd>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          <section className="lyflow-sheet__group">
            <h3>连线查看器</h3>
            <ul>
              <li data-testid="shortcut-peekEscape">
                <span className="lyflow-sheet__label">
                  有浮窗且没有运行在跑时，关掉最前面的那一个（否则 Esc 仍是「取消运行」）
                </span>
                <span className="lyflow-sheet__scope">{SCOPE_LABEL.global}</span>
                <span className="lyflow-sheet__keys">
                  <kbd>Escape</kbd>
                </span>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
