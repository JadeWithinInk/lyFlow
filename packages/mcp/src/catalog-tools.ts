import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { ArtifactStore } from './artifacts.ts';
import type { LyFlowHttp } from './http.ts';
import { firstSentence, matches, nearest } from './text.ts';
import { bad, input, ok, output, readOnly, tool } from './tool.ts';

export function registerCatalogTools(
  server: McpServer,
  http: LyFlowHttp,
  artifacts: ArtifactStore,
): void {
  server.registerTool(
    'read_artifact',
    {
      title: '分页读取完整结果',
      description:
        '用返回的 artifactId 读取完整结果；嵌套数组按 offset/limit 分页，fields 选择值路径。',
      inputSchema: input({
        artifactId: z.string(),
        fields: z.array(z.string()).optional(),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      outputSchema: output({
        artifactId: z.string(),
        path: z.string(),
        kind: z.enum(['json', 'jsonl']),
        bytes: z.number(),
        sha256: z.string(),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
      return ok(await artifacts.read(args.artifactId, args));
    }),
  );

  server.registerTool(
    'list_operators',
    {
      title: '列出算子',
      description:
        '按包、分类、关键词过滤算子，每个只给一行。先用它找到 id，再用 get_operator 看细节。',
      inputSchema: input({
        pack: z.string().optional().describe('只看这个算子包，例如 gap'),
        category: z.string().optional().describe('分类前缀，例如 滤波 或 gap'),
        query: z.string().optional().describe('在 id / label / keywords / doc 上做子串匹配'),
      }),
      outputSchema: output({
        count: z.number(),
        total: z.number(),
        operators: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
      const bundle = await http.manifest();
      const rows = bundle.operators
        .filter((op) => (args.pack ? op.pack === args.pack : true))
        .filter((op) => (args.category ? (op.category ?? '').startsWith(args.category) : true))
        .filter((op) =>
          args.query
            ? matches(args.query, [op.id, op.label, op.doc, ...(op.keywords ?? [])])
            : true,
        )
        .map((op) => {
          const row: Record<string, unknown> = {
            id: op.id,
            label: op.label,
            category: op.category,
            doc: firstSentence(op.doc),
          };
          if (op.pack) row['pack'] = op.pack;
          return row;
        });
      return ok({ count: rows.length, total: bundle.operators.length, operators: rows });
    }),
  );

  server.registerTool(
    'get_operator',
    {
      title: '看一个算子',
      description: '算子的全量描述（端口、参数、doc）。找不到时给最接近的几个 id。',
      inputSchema: input({ id: z.string().describe('算子 id，例如 gap.notch_width') }),
      outputSchema: output({ id: z.string() }),
      annotations: readOnly,
    },
    tool(async (args) => {
      const bundle = await http.manifest();
      const op =
        bundle.operators.find((o) => o.id === args.id) ??
        bundle.operators.find((o) => (o.aliases ?? []).includes(args.id));
      if (!op) {
        return bad(`没有算子 ${args.id}`, {
          nearest: nearest(
            args.id,
            bundle.operators.map((o) => o.id),
            3,
          ),
        });
      }
      return ok({ ...op });
    }),
  );

  server.registerTool(
    'list_port_types',
    {
      title: '列出端口类型',
      description:
        '端口类型表：名字、颜色、可隐式转换到哪些类型、一句说明；另附 bundles —— ' +
        '端口类型 Bundle<kind> 的字段表（取字段时写 <port>.<field>）。',
      inputSchema: input({}),
      outputSchema: output({ types: z.array(z.unknown()), bundles: z.array(z.unknown()) }),
      annotations: readOnly,
    },
    tool(async () => {
      const bundle = await http.manifest();
      return ok({ types: bundle.types, bundles: bundle.bundles ?? [] });
    }),
  );
}
