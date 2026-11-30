import { useEffect, useState } from 'react';
import { transport } from '../transport';
import { useManifestStore } from '../store/manifest';
import { useUiStore } from '../store/ui';

export function useRuntimeCapabilities() {
  const coreInfo = useManifestStore((state) => state.coreInfo);
  const [capabilities, setCapabilities] = useState<{
    resultBindings?: boolean;
    cloudSampling?: 'ordered-stride-v1';
  }>({});
  useEffect(() => {
    let cancelled = false;
    setCapabilities({});
    void transport
      .getRuntimeCapabilities?.()
      .then((value) => {
        if (!cancelled) setCapabilities(value);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        useUiStore
          .getState()
          .showToast(
            `读取运行时能力失败：${error instanceof Error ? error.message : String(error)}`,
            'warn',
          );
      });
    return () => {
      cancelled = true;
    };
  }, [coreInfo]);
  return capabilities;
}
