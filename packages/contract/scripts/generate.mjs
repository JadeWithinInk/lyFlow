// 从 schema/*.schema.json 生成本包的 .d.ts。`--check` 只比对、不写盘，生成物与 schema 不一致时退出码为 1。
//
// 只翻译 schema 实际用到的子集，规则：
// - 类型名：根取 title；$defs 取 title，没有就把键名转成 PascalCase；其余子 schema 带 title 的提升为具名类型。
// - 对象：additionalProperties 为 true 时加 `[k: string]: unknown`，为 schema 时生成索引签名；
//   没写或为 false 时，有 properties 就是封闭对象，没有 properties 就是 `{ [k: string]: unknown }`。
// - allOf 中的 $ref 生成交叉类型；required 里列出、却只在被引用一方声明的字段用 Required<Pick<…>> 收紧。
// - dependentRequired 里互相依赖的一组可选字段生成「全在或全不在」的联合。
// - oneOf / anyOf 的分支带类型信息时生成联合，每个分支并入父对象的字段；只有 required 的分支
//   （二选一之类的约束）以及 if / then、propertyNames、minItems 等只约束取值的关键字不进类型。
// - 没有任何类型关键字的 schema 是 unknown。
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import prettier from 'prettier';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const schemaDir = resolve(packageDir, '../../schema');
const TARGETS = ['graph-doc', 'operator-manifest', 'snippet', 'execution-event'];

const docs = new Map();
for (const file of (await readdir(schemaDir)).sort()) {
  if (!file.endsWith('.schema.json')) continue;
  const schema = JSON.parse(await readFile(join(schemaDir, file), 'utf8'));
  docs.set(schema.$id, { file, base: file.replace(/\.schema\.json$/, ''), schema });
}
const docOf = (base) => [...docs.values()].find((d) => d.base === base);

function resolveRef(ref, doc) {
  const [url, pointer = ''] = ref.split('#');
  const target = url ? docs.get(new URL(url, doc.schema.$id).href) : doc;
  if (!target) throw new Error(`${doc.file}: 无法解析 $ref ${ref}`);
  let node = target.schema;
  for (const part of pointer.split('/').filter(Boolean)) {
    node = node?.[part.replaceAll('~1', '/').replaceAll('~0', '~')];
  }
  if (node === undefined) throw new Error(`${doc.file}: $ref ${ref} 指向不存在的位置`);
  return { schema: node, doc: target };
}

const pascal = (key) => key.replace(/(^|[-_.])([a-z0-9])/gi, (_, __, c) => c.toUpperCase());

// schema 对象 → { name, base }
const named = new Map();
const declared = new Map();
// 具名的 oneOf 分支 → 父对象（去掉 oneOf 本身），声明时并进去
const parentOf = new Map();
function register(schema, name, base) {
  const owner = declared.get(name);
  if (owner && owner !== schema) throw new Error(`类型名 ${name} 重复（${base}）`);
  declared.set(name, schema);
  named.set(schema, { name, base });
}
function collectTitled(schema, base, isTop) {
  if (!schema || typeof schema !== 'object') return;
  if (Array.isArray(schema)) return schema.forEach((s) => collectTitled(s, base, false));
  if (!isTop && typeof schema.title === 'string' && !named.has(schema)) {
    register(schema, schema.title, base);
  }
  const branches = schema.oneOf ?? schema.anyOf;
  if (branches && !constraintOnly(branches)) {
    const { oneOf: _o, anyOf: _a, title: _t, description: _d, ...rest } = schema;
    for (const branch of branches) parentOf.set(branch, rest);
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$defs' || key === 'const' || key === 'enum' || key === 'default') continue;
    if (key === 'properties') {
      for (const sub of Object.values(value)) collectTitled(sub, base, false);
    } else collectTitled(value, base, false);
  }
}
const TYPE_KEYS = [
  '$ref',
  'type',
  'const',
  'enum',
  'properties',
  'additionalProperties',
  'items',
  'prefixItems',
  'allOf',
  'oneOf',
  'anyOf',
];
const typed = (s) => s && typeof s === 'object' && TYPE_KEYS.some((k) => k in s);
const constraintOnly = (branches) => branches.every((b) => !typed(b));

for (const base of TARGETS) {
  const { schema } = docOf(base);
  register(schema, schema.title, base);
  for (const [key, def] of Object.entries(schema.$defs ?? {})) {
    register(def, def.title ?? pascal(key), base);
  }
}
for (const base of TARGETS) {
  const { schema } = docOf(base);
  collectTitled(schema, base, true);
  for (const def of Object.values(schema.$defs ?? {})) collectTitled(def, base, true);
}

function comment(text, indent = '') {
  if (!text) return '';
  const lines = String(text).replaceAll('*/', '*\\/').split('\n');
  return `${indent}/**\n${lines.map((l) => `${indent} * ${l}`.trimEnd()).join('\n')}\n${indent} */\n`;
}

function topLevelHas(text, chars) {
  let depth = 0;
  let quote = null;
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if ('{[(<'.includes(c)) depth++;
    else if ('}])>'.includes(c)) depth--;
    else if (depth === 0 && chars.includes(c)) return true;
  }
  return false;
}
const union = (parts) => [...new Set(parts)].join(' | ') || 'never';
const wrap = (t) => (topLevelHas(t, '|&') ? `(${t})` : t);
const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));

class Module {
  constructor(base) {
    this.base = base;
    this.doc = docOf(base);
    this.imports = new Map();
  }

  nameOf(schema) {
    const entry = named.get(schema);
    if (!entry) return null;
    if (entry.base !== this.base) {
      if (!this.imports.has(entry.base)) this.imports.set(entry.base, new Set());
      this.imports.get(entry.base).add(entry.name);
    }
    return entry.name;
  }

  deref(schema, doc) {
    let current = { schema, doc };
    while (current.schema?.$ref && !named.has(current.schema)) {
      current = resolveRef(current.schema.$ref, current.doc);
    }
    return current;
  }

  type(schema, doc, top = false) {
    if (schema === true || schema === undefined) return 'unknown';
    if (schema === false) return 'never';
    if (!top) {
      const name = this.nameOf(schema);
      if (name) return name;
    }
    if (schema.$ref) {
      const target = resolveRef(schema.$ref, doc);
      return this.type(target.schema, target.doc);
    }
    if ('const' in schema) return JSON.stringify(schema.const);
    if (schema.enum) return union(schema.enum.map((v) => JSON.stringify(v)));
    const branches = schema.oneOf ?? schema.anyOf;
    if (branches && !constraintOnly(branches)) {
      const { oneOf: _o, anyOf: _a, title: _t, description: _d, ...rest } = schema;
      return union(branches.map((b) => this.branch(rest, b, doc)));
    }
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    if (types.length === 0) {
      if (schema.properties || schema.additionalProperties !== undefined || schema.allOf)
        return this.object(schema, doc);
      if (schema.items || schema.prefixItems) return this.array(schema, doc);
      return 'unknown';
    }
    return union(
      types.map((t) => {
        switch (t) {
          case 'string':
            return 'string';
          case 'integer':
          case 'number':
            return 'number';
          case 'boolean':
            return 'boolean';
          case 'null':
            return 'null';
          case 'array':
            return this.array(schema, doc);
          case 'object':
            return this.object(schema, doc);
          default:
            throw new Error(`${doc.file}: 不支持的 type ${t}`);
        }
      }),
    );
  }

  // 分支并入父对象：父对象的字段在前，分支同名字段覆盖，required 取并集。
  branch(parent, branch, doc) {
    const name = this.nameOf(branch);
    if (name) return name;
    return this.type(this.merged(parent, branch), doc, true);
  }

  merged(parent, branch) {
    return {
      ...parent,
      ...branch,
      properties: { ...parent.properties, ...branch.properties },
      required: [...new Set([...(parent.required ?? []), ...(branch.required ?? [])])],
    };
  }

  array(schema, doc) {
    const prefix = schema.prefixItems;
    if (prefix && schema.minItems === prefix.length && schema.maxItems === prefix.length) {
      return `[${prefix.map((s) => this.type(s, doc)).join(', ')}]`;
    }
    return `${wrap(this.type(schema.items, doc))}[]`;
  }

  // dependentRequired 里互相依赖的一组可选字段：要么全在，要么全不在。
  together(schema, doc) {
    const deps = schema.dependentRequired ?? {};
    const groups = [];
    const seen = new Set();
    for (const [name, others] of Object.entries(deps)) {
      if (seen.has(name)) continue;
      const group = [name, ...others];
      for (const n of group) {
        const back = new Set([n, ...(deps[n] ?? [])]);
        if (group.some((m) => !back.has(m)) || (schema.required ?? []).includes(n))
          throw new Error(`${doc.file}: dependentRequired 只支持互相依赖的一组可选字段`);
        seen.add(n);
      }
      groups.push(group);
    }
    return groups;
  }

  // 返回 { bases: [类型文本], body: 对象字面量或 null }
  objectParts(schema, doc, indent) {
    const bases = [];
    const inherited = new Map();
    for (const member of schema.allOf ?? []) {
      if (!member.$ref) {
        if (typed(member)) throw new Error(`${doc.file}: allOf 只支持 $ref 与纯约束分支`);
        continue;
      }
      const target = this.deref(member, doc);
      bases.push(this.type(target.schema, target.doc));
      for (const name of Object.keys(target.schema.properties ?? {}))
        inherited.set(name, bases.at(-1));
    }
    const required = new Set(schema.required ?? []);
    const grouped = new Set();
    for (const group of this.together(schema, doc)) {
      const present = group.map((n) => {
        const prop = schema.properties[n];
        return `${comment(prop.description, indent)}${indent}${key(n)}: ${this.type(prop, doc)};`;
      });
      const absent = group.map((n) => `${indent}${key(n)}?: never;`);
      bases.push(`({\n${present.join('\n')}\n} | {\n${absent.join('\n')}\n})`);
      for (const n of group) grouped.add(n);
    }
    const lines = [];
    for (const [name, prop] of Object.entries(schema.properties ?? {})) {
      if (grouped.has(name) || (inherited.has(name) && !typed(prop))) continue;
      const optional = required.has(name) ? '' : '?';
      lines.push(
        `${comment(prop.description, indent)}${indent}${key(name)}${optional}: ${this.type(prop, doc)};`,
      );
    }
    const raised = [...required].filter(
      (n) =>
        !(n in (schema.properties ?? {})) || (inherited.has(n) && !typed(schema.properties[n])),
    );
    const byBase = new Map();
    for (const n of raised) {
      const base = inherited.get(n);
      if (!base) throw new Error(`${doc.file}: required 字段 ${n} 没有声明`);
      if (!byBase.has(base)) byBase.set(base, []);
      byBase.get(base).push(n);
    }
    for (const [base, names] of byBase) {
      bases.push(`Required<Pick<${base}, ${names.map((n) => JSON.stringify(n)).join(' | ')}>>`);
    }
    const extra = schema.additionalProperties;
    if (extra === true || (extra === undefined && !schema.properties && bases.length === 0)) {
      lines.push(`${indent}[k: string]: unknown;`);
    } else if (extra && typeof extra === 'object') {
      lines.push(`${indent}[k: string]: ${this.type(extra, doc)};`);
    }
    if (lines.length === 0 && bases.length > 0) return { bases, body: null };
    return { bases, body: lines.length ? `{\n${lines.join('\n')}\n}` : '{}' };
  }

  object(schema, doc) {
    const { bases, body } = this.objectParts(schema, doc, '  ');
    return [...bases, ...(body ? [body] : [])].join(' & ');
  }

  declaration(own, name) {
    const doc = this.doc;
    const schema = parentOf.has(own) ? this.merged(parentOf.get(own), own) : own;
    const header = comment(own.description);
    const isObject =
      !('const' in schema) &&
      !schema.enum &&
      !schema.$ref &&
      !((schema.oneOf ?? schema.anyOf) && !constraintOnly(schema.oneOf ?? schema.anyOf)) &&
      (schema.type === 'object' || (!schema.type && (schema.properties || schema.allOf)));
    if (isObject) {
      const { bases, body } = this.objectParts(schema, doc, '  ');
      if (bases.length === 0) return `${header}export interface ${name} ${body}\n`;
      return `${header}export type ${name} = ${[...bases, ...(body ? [body] : [])].join(' & ')};\n`;
    }
    return `${header}export type ${name} = ${this.type(schema, doc, true)};\n`;
  }

  render() {
    const out = [];
    for (const [schema, entry] of named) {
      if (entry.base === this.base) out.push(this.declaration(schema, entry.name));
    }
    const imports = [...this.imports]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([base, names]) => `import type { ${[...names].sort().join(', ')} } from './${base}.js';\n`,
      )
      .join('');
    return (
      `// 由 packages/contract/scripts/generate.mjs 从 schema/${this.doc.file} 生成，不要手改。\n\n` +
      (imports ? `${imports}\n` : '') +
      out.join('\n')
    );
  }
}

const config = await prettier.resolveConfig(join(packageDir, 'index.d.ts'));
const outputs = new Map();
for (const base of TARGETS) {
  const text = new Module(base).render();
  outputs.set(`${base}.d.ts`, await prettier.format(text, { ...config, parser: 'typescript' }));
}
outputs.set(
  'index.d.ts',
  await prettier.format(
    `// 由 packages/contract/scripts/generate.mjs 生成，不要手改。\n\n${TARGETS.map((b) => `export type * from './${b}.js';\n`).join('')}`,
    { ...config, parser: 'typescript' },
  ),
);

const check = process.argv.includes('--check');
const stale = [];
for (const [file, text] of outputs) {
  const path = join(packageDir, file);
  const current = await readFile(path, 'utf8').catch(() => null);
  if (current === text) continue;
  if (check) stale.push(file);
  else await writeFile(path, text);
}
if (stale.length > 0) {
  console.error(
    `@lyflow/contract 的生成物与 schema 不一致：${stale.join('、')}。运行 pnpm --filter @lyflow/contract generate 后提交。`,
  );
  process.exit(1);
}
