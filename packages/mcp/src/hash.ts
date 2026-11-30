import fs from 'node:fs';
import crypto from 'node:crypto';

import { object } from './summary.ts';

export function digest(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(object(v))
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, canonical(x)]),
          )
        : v;
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical(value)) ?? 'null')
    .digest('hex');
}

export function hashFile(hash: crypto.Hash, file: string): number {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(128 * 1024);
  let bytes = 0;
  try {
    for (let n; (n = fs.readSync(fd, buf)) > 0; ) {
      bytes += n;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return bytes;
}
