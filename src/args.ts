/**
 * 参数守卫：调用实现之前，按 describe.json 的 schema 做一次确定性校验。
 *
 * 起因是一次真实事故：模型把 `ops_patch` 的 `new` 写成 `new_string`，宿主不替插件拦 schema，
 * `String(args.new ?? '')` 把 undefined 静默变成空串 → 整段原文被当成「删除」抹掉，回执还说成功。
 * 所以这里宁可显式报 `E_INPUT`，绝不猜、绝不静默补空值。
 *
 * 校验四件事：
 * 1. 必填键在不在（`undefined` / `null` 都算缺）；
 * 2. 有没有多余的键——并在错传名能对应到本工具真有的参数时给出精准纠错；
 * 3. 类型对不对（数字类型接受「长得像数字的字符串」并就地转成数字，别的类型不迁就）；
 * 4. 数组项也要过关（`edits[]` 这种子结构同样不能带病执行）。
 */
import { toolSpecs } from './describe.ts';

type Rec = Record<string, unknown>;

interface SchemaLike {
  type?: string;
  enum?: unknown[];
  properties?: Record<string, SchemaLike>;
  required?: string[];
  items?: SchemaLike;
}

/** 常见错传名 → 本包认可的参数名（只在这条工具真有那个参数时才提示）。 */
const ALIASES: Record<string, string[]> = {
  new_string: ['new'],
  newString: ['new'],
  new_str: ['new'],
  newText: ['new'],
  new_text: ['new'],
  replacement: ['new'],
  replacement_text: ['new'],
  replace_with: ['new'],
  with: ['new'],
  old_string: ['old'],
  oldString: ['old'],
  old_str: ['old'],
  oldText: ['old'],
  old_text: ['old'],
  find_text: ['old'],
  target: ['old', 'path', 'ref'],
  text: ['content', 'command'],
  body_text: ['content'],
  data: ['content'],
  value: ['content'],
  file_path: ['path'],
  filePath: ['path'],
  filepath: ['path'],
  filename: ['path'],
  file: ['path'],
  dir: ['path', 'cwd'],
  directory: ['path'],
  folder: ['path'],
  workdir: ['cwd'],
  work_dir: ['cwd'],
  workingDirectory: ['cwd'],
  working_directory: ['cwd'],
  cwdPath: ['cwd'],
  timeout: ['timeoutMs'],
  timeout_ms: ['timeoutMs'],
  max_results: ['maxResults'],
  maxResultsCount: ['maxResults'],
  max_chars: ['maxChars'],
  maxCharsCount: ['maxChars'],
  max_bytes: ['maxBytes'],
  script_path: ['scriptPath'],
  script: ['scriptPath', 'command'],
  cmd: ['command'],
  ref_id: ['ref'],
  regex: ['pattern', 'filter'],
  edit: ['edits'],
  changes: ['edits'],
  patches: ['edits'],
};

/** 这段值的简短描述，报错里用。 */
function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (typeof value === 'string') {
    const flat = value.replace(/\s+/g, ' ').trim();
    return `字符串「${flat.length > 40 ? `${flat.slice(0, 40)}…` : flat}」`;
  }
  if (typeof value === 'object') return '对象';
  return `${typeof value} ${String(value)}`;
}

/** 未知键报错：能对上别名就给「请用 xxx」，对不上就列出本工具认的键。 */
function unknownKey(tool: string, key: string, props: Record<string, SchemaLike>): string {
  const known = Object.keys(props);
  const mapped = (ALIASES[key] ?? []).find((name) => known.includes(name));
  if (mapped) {
    return `[err E_INPUT] ${tool} 不认识参数 ${key}；请用 ${mapped}（本工具不认 ${key}）`
      + `\n[next] 本工具认这些参数：${known.join(' / ')}`;
  }
  return `[err E_INPUT] ${tool} 不认识参数 ${key}`
    + `\n[next] 本工具认这些参数：${known.join(' / ')}；多余的键会被拒绝，避免静默改写`;
}

function typeName(value: unknown): string {
  if (Array.isArray(value)) return '数组';
  if (value === null) return 'null';
  const map: Record<string, string> = {
    string: '字符串',
    number: '数字',
    boolean: '布尔值',
    object: '对象',
    undefined: '空',
  };
  return map[typeof value] ?? typeof value;
}

/** 数组项的紧凑描述，用于「第 2 项缺 old」这类报错。 */
function label(index: number): string {
  return `第 ${index + 1} 项`;
}

/**
 * 单值校验；数组会递归检查 items，对象会检查自己的 properties / required / 未知键。
 * `pathLabel` 是给人看的路径，如 `ops_patch.edits` 或 `ops_patch.edits 第 2 项`。
 */
function checkValue(tool: string, pathLabel: string, spec: SchemaLike, value: unknown): string | null {
  const type = spec?.type;
  if (!type) return null;
  if (type === 'string') {
    if (typeof value === 'string') return null;
    return `[err E_INPUT] ${pathLabel} 必须是字符串，现在给的是${typeName(value)}（${describeValue(value)}）`;
  }
  if (type === 'integer' || type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value) && (type === 'number' || Number.isInteger(value))) {
      return null;
    }
    return `[err E_INPUT] ${pathLabel} 必须是${type === 'integer' ? '整数' : '数字'}（不要加引号），`
      + `现在给的是${typeName(value)}（${describeValue(value)}）`;
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return null;
    return `[err E_INPUT] ${pathLabel} 必须是 true/false，现在给的是${typeName(value)}（${describeValue(value)}）`;
  }
  if (type === 'array') {
    if (!Array.isArray(value)) {
      return `[err E_INPUT] ${pathLabel} 必须是数组，现在给的是${typeName(value)}（${describeValue(value)}）`;
    }
    const itemSpec = spec.items;
    if (!itemSpec) return null;
    for (const [index, item] of value.entries()) {
      const itemError = checkValue(tool, `${pathLabel} ${label(index)}`, itemSpec, item);
      if (itemError) return itemError;
    }
    return null;
  }
  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return `[err E_INPUT] ${pathLabel} 必须是对象，现在给的是${typeName(value)}（${describeValue(value)}）`;
    }
    return checkObject(tool, pathLabel, spec, value as Rec);
  }
  return null;
}

/** 对象级校验：未知键 → 必填 → 逐个类型。顺序是刻意的，错传名要能优先报出「请用 xxx」。 */
function checkObject(tool: string, pathLabel: string, spec: SchemaLike, bag: Rec, extraKeys: readonly string[] = []): string | null {
  const props = spec.properties ?? {};
  const known = Object.keys(props);
  const scope = pathLabel === tool ? tool : pathLabel;

  for (const key of Object.keys(bag)) {
    if (bag[key] === undefined) continue;
    if (known.includes(key) || (pathLabel === tool && extraKeys.includes(key))) continue;
    return unknownKey(scope, key, props);
  }
  for (const key of spec.required ?? []) {
    const value = bag[key];
    if (value === undefined || value === null) {
      return `[err E_INPUT] ${scope} 缺少必填参数：${key}`
        + `\n[next] 这里认这些参数：${known.join(' / ')}`;
    }
  }
  for (const key of known) {
    if (!(key in bag)) continue;
    const error = checkValue(tool, `${scope}.${key}`, props[key], bag[key]);
    if (error) return error;
  }
  return null;
}

/**
 * 校验一次工具调用的入参；合法返回 null，不合法返回 `[err E_INPUT] …` 回执。
 *
 * `extraKeys` 给 batch 这类「子项还要带调度字段」的场景开一扇小门（如 reads[].from）。
 * 数字类型的字符串会被就地转成数字，让宽容度和实现里的 `Number()` 保持一致。
 */
export function validateArgs(tool: string, args: unknown, extraKeys: readonly string[] = []): string | null {
  const spec = toolSpecs().get(tool);
  if (!spec) return null;
  const params = (spec as unknown as { parameters?: SchemaLike }).parameters;
  if (!params) return null;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return `[err E_INPUT] ${tool} 的入参必须是对象`;
  }
  const bag = args as Rec;
  const error = checkObject(tool, tool, params, bag, extraKeys);
  if (error) return error;

  // 数字项写成字符串时顺手转成数字，和实现里的 Number() 语义对齐。
  for (const [key, value] of Object.entries(bag)) {
    const type = params.properties?.[key]?.type;
    if (type !== 'integer' && type !== 'number') continue;
    if (typeof value !== 'string' || !value.trim()) continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    if (type === 'integer' && !Number.isInteger(n)) continue;
    bag[key] = n;
  }
  return null;
}
