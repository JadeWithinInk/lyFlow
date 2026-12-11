import { useEffect, useState } from 'react';
import { transport } from '../transport';
import type { RenderRequest } from '../transport/types';
import { errorMessage } from '../lib/errors';

interface Rendered {
  url: string;
  pending: boolean;
  error: string;
}

/** 经 transport 把请求渲染成 SVG 的 object URL。请求换了以后旧回包作废。
 *  `source` 是结果的来源（哪次运行的哪份数据）：来源不变、只换了画法时，新结果回来前保留上一张图并标 pending；
 *  来源变了就不再给出旧图，免得别的运行的结果盖在新数据上。失败时清掉图、给出错误。 */
export function useRenderedSvg(request: RenderRequest | null, source: unknown): Rendered {
  const [state, setState] = useState<Rendered & { source: unknown }>({
    url: '',
    pending: false,
    error: '',
    source,
  });
  useEffect(() => {
    if (!request) {
      setState({ url: '', pending: false, error: '', source });
      return;
    }
    let cancelled = false;
    setState((prev) => ({
      url: Object.is(prev.source, source) ? prev.url : '',
      pending: true,
      error: '',
      source,
    }));
    transport.renderSvg(request).then(
      (svg) => {
        if (cancelled) return;
        const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        setState({ url, pending: false, error: '', source });
      },
      (error: unknown) => {
        if (!cancelled) setState({ url: '', pending: false, error: errorMessage(error), source });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [request, source]);
  useEffect(() => {
    const url = state.url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [state.url]);
  if (!Object.is(state.source, source)) return { url: '', pending: request !== null, error: '' };
  return { url: state.url, pending: state.pending, error: state.error };
}
