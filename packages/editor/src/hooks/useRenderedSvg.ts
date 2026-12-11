import { useEffect, useState } from 'react';
import { transport } from '../transport';
import type { RenderRequest } from '../transport/types';
import { errorMessage } from '../lib/errors';

interface Rendered {
  url: string;
  pending: boolean;
  error: string;
}

/** 经 transport 把请求渲染成 SVG 的 object URL。请求换了以后旧回包作废；
 *  新结果回来前保留上一张图并标 pending，失败时清掉图、给出错误。 */
export function useRenderedSvg(request: RenderRequest | null): Rendered {
  const [state, setState] = useState<Rendered>({ url: '', pending: false, error: '' });
  useEffect(() => {
    if (!request) {
      setState({ url: '', pending: false, error: '' });
      return;
    }
    let cancelled = false;
    setState((prev) => ({ ...prev, pending: true, error: '' }));
    transport.renderSvg(request).then(
      (svg) => {
        if (cancelled) return;
        const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        setState({ url, pending: false, error: '' });
      },
      (error: unknown) => {
        if (!cancelled) setState({ url: '', pending: false, error: errorMessage(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [request]);
  useEffect(() => {
    const url = state.url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [state.url]);
  return state;
}
