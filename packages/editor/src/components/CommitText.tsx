// 失焦或回车才提交的一行文字框（一次编辑一条撤销），Esc 撤回。图名、节点标题、子图名用它：以前这几处
// onChange 直接写 store，每敲一个字就是一条撤销 —— 中文输入法拼音没上屏的那几下也算，Ctrl+Z 得一个字一个字地
// 退回去，退的路上还有拼音。

import type { InputHTMLAttributes } from 'react';

import { useDraftText } from '../hooks/useDraftText';

type Passthrough = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'onBlur' | 'onFocus' | 'onKeyDown'
>;

export function CommitText({
  value,
  onCommit,
  ...rest
}: Passthrough & { value: string; onCommit: (text: string) => void }) {
  const draft = useDraftText(value);
  const commit = () => {
    if (draft.finish() && draft.text !== value) onCommit(draft.text);
  };

  return (
    <input
      {...rest}
      value={draft.text}
      onFocus={() => draft.setEditing(true)}
      onChange={(e) => draft.edit(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') draft.cancel(e.currentTarget);
      }}
    />
  );
}
