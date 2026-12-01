import { asText } from '@lyflow/visualization';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { JsonLine } from './cli.ts';
import type { Config } from './config.ts';
import { HttpError } from './http.ts';

export type ToolResult = {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

export const input = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

export const output = (shape: z.ZodRawShape) => z.object(shape).passthrough();

export const readOnly = { readOnlyHint: true, openWorldHint: false };

export function writes(hints: { destructive: boolean; idempotent: boolean }) {
  return {
    readOnlyHint: false,
    destructiveHint: hints.destructive,
    idempotentHint: hints.idempotent,
    openWorldHint: false,
  };
}

export function ok(value: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

export function image(png: Buffer, details: Record<string, unknown>): ToolResult {
  return {
    content: [
      { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
      { type: 'text', text: JSON.stringify(details) },
    ],
    structuredContent: details,
  };
}

export function bad(message: string, extra?: Record<string, unknown>): ToolResult {
  const body = extra ? { error: message, ...extra } : { error: message };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

function failed(e: unknown): ToolResult {
  if (e instanceof HttpError) return bad(e.message, { httpStatus: e.status });
  return bad(e instanceof Error ? e.message : String(e));
}

export function tool<A, E>(
  handler: (args: A, extra: E) => Promise<ToolResult>,
): (args: A, extra: E) => Promise<ToolResult> {
  return async (args, extra) => {
    try {
      return await handler(args, extra);
    } catch (e) {
      return failed(e);
    }
  };
}

export function workRun(config: Config, prefix: string): string {
  const dir = path.join(config.workDir, `${prefix}-${crypto.randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** eval / perturb 的进度通知：客户端带了 progressToken 才发，CLI 每交出一行（kind = rowKind）发一条。
 *  总数 CLI 事先不说（参数组 × 样本要跑起来才知道），所以只报第几行。发不出去不影响这次调用。 */
export function rowProgress(
  extra: ToolExtra,
  rowKind: string,
): ((line: JsonLine) => void) | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  let rows = 0;
  return (line) => {
    if (line.value['kind'] !== rowKind) return;
    rows += 1;
    const sample = asText(line.value['sample'] ?? '-');
    const status = asText(line.value['status'] ?? '');
    extra
      .sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken: token,
          progress: rows,
          message: `第 ${rows} 行：${sample} ${status}`,
        },
      })
      .catch(() => {});
  };
}

export const CLI_MISSING =
  '没有配置 LYFLOW_CLI。eval / perturb / diff_graphs / patch_graph / get_params / list_recipes / list_metrics ' +
  '（以及带 recipe 的 run_graph）起的是本地 ' +
  'lyflow 可执行文件，把它的路径放进 MCP 服务的环境变量 LYFLOW_CLI 再试。';
