/**
 * 本机文件工具的真实实现：读、写、改、找、目录树、跑命令、批量。
 *
 * 三条硬规则：
 * 1. 输出永远封顶，截断必须明说，并给出续读指针——不能静默丢内容；
 * 2. 失败返回结构化错误码，不抛异常；副作用不明的要标 effect unknown；
 * 3. 扫描类结果被截断时明说「不是全部」，别让模型以为扫完了。
 *
 * ops_fetch 在 net.ts，ops_git 在 git.ts。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename as pathBasename, dirname, join, relative, sep } from 'node:path';

import { validateArgs } from './args.ts';
import { atomicWriteFile } from './atomic.ts';
import { resolveLimits, type OpsLimits } from './config.ts';
import { isDeniedWriteTarget, resolvePath } from './paths.ts';
import { cleanEngineStderr, looksPowerShellScript, resolveEngine, runShell } from './shell.ts';
import { bytes, clip, err, headTail, numbered, ok, oneLine, revision, visualizeWhitespace } from './text.ts';

export { resolvePath } from './paths.ts';

const READ_DEFAULT_BYTES = 8_000;
const READ_MAX_BYTES = 64_000;
const READ_DEFAULT_LINES = 100;
const READ_MAX_LINES = 2_000;
const MEMO_MAX = 200;

const SCAN_MAX_FILES = 20_000;
const SCAN_MAX_DEPTH = 12;
const SCAN_MAX_FILE_BYTES = 2 * 1024 * 1024;
const FIND_DEFAULT_RESULTS = 30;
const FIND_MAX_RESULTS = 500;
const MATCHES_PER_FILE = 5;

const DEFAULT_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__',
  '.next', 'target', '.pnpm', '.cache', 'coverage', '.idea', '.vs',
]);

function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^(?:.*/)?${out}$`, 'i');
}

type FindMode = 'files' | 'content';

interface FindQuery {
  pattern: string;
  mode: FindMode;
  root: string;
  includes: RegExp[];
  excludes: RegExp[];
  ignoreCase: boolean;
  maxResults: number;
  skip: number;
  context: number;
  sinceMs: number;
  /** `path` 指向单个文件：解除「每个文件最多 5 条」的限制，按 maxResults 分页。 */
  singleFile: boolean;
  /** mode=files 时列什么。 */
  kind: 'file' | 'directory' | 'all';
  /** 是否放行点开头的隐藏条目（node_modules / .git 等始终跳过）。 */
  includeHidden: boolean;
}

/** 解析 30m / 2h / 1d / 7d 或 ISO 时间，得到「不早于」的时间戳。 */
function parseSince(raw: unknown): { ms: number } | { error: string } {
  const text = String(raw ?? '').trim();
  if (!text) return { ms: 0 };
  const rel = /^(\d+)\s*(s|m|h|d|w)$/i.exec(text);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const factor: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
    return { ms: Date.now() - n * factor[unit] };
  }
  const abs = Date.parse(text);
  if (Number.isFinite(abs)) return { ms: abs };
  return { error: `since 看不懂：${oneLine(text, 40)}` };
}

interface WalkEntry {
  abs: string;
  rel: string;
  /** 目录条目：只有 mode=files 且 kind≠file 时才会收进来。 */
  isDir?: boolean;
}

/** 记忆上一次给过全文的范围：同一范围 + 同样内容就不再重发。 */
const readMemo = new Map<string, { rev: string; lines: number }>();

export function clearReadMemo(): void {
  readMemo.clear();
}

/** 某个文件被写过之后，把它所有读缓存作废，别让回执把旧内容当成「没变」。 */
function forgetRead(abs: string): void {
  const prefix = `${abs}|`;
  for (const key of [...readMemo.keys()]) if (key.startsWith(prefix)) readMemo.delete(key);
}

export class Ops {
  private readonly limits: () => OpsLimits;

  /** 每次调用现读限制，面板改完即时生效。 */
  constructor(limits: () => OpsLimits = () => resolveLimits(undefined)) {
    this.limits = limits;
  }

  // ── ops_read ────────────────────────────────────────────────────────────
  read(args: Record<string, unknown>): string {
    const L = this.limits();
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) return err('E_INPUT', 'path 不能为空', '给一个文件绝对路径');
    const abs = resolvePath(rawPath);
    const maxBytesRaw = Number(args.maxBytes ?? L.readBytes);
    const maxBytes = Number.isFinite(maxBytesRaw)
      ? Math.min(Math.max(maxBytesRaw, 400), READ_MAX_BYTES)
      : L.readBytes;
    const limitRaw = Number(args.limit ?? L.readLines);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(Math.trunc(limitRaw), 1), READ_MAX_LINES)
      : L.readLines;
    const fresh = args.fresh === true;

    try {
      const stat = statSync(abs);
      if (stat.isDirectory()) {
        const entries = readdirSync(abs, { withFileTypes: true }).slice(0, 200);
        const listing = entries.map((e) => `${e.isDirectory() ? 'dir ' : 'file'} ${e.name}`);
        return [ok('read', `这是目录，共 ${entries.length} 项（最多列 200）`), ...listing].join('\n');
      }
      const buf = readFileSync(abs);
      const probe = buf.subarray(0, 8192);
      if (probe.includes(0)) {
        return err(
          'E_BINARY',
          `${abs} 看起来是二进制文件（${(buf.byteLength / 1024).toFixed(1)} KB，前 8 KB 里含 0 字节）`,
          '文本工具读不了它；看图/PDF 请用支持多模态的工具，或先转成文本再读',
        );
      }
      const raw = buf.toString('utf8');
      const hasBom = raw.charCodeAt(0) === 0xfeff;
      const lines = raw.split(/\r?\n/);
      // 展示层去掉 BOM：它不是内容，留着只会让首行看起来多个看不见的字符、被模型抄进 old。
      // 只改显示，revision 仍按原始字节算（带不带 BOM 是两份不同内容，CAS 语义不变）。
      if (hasBom && lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
      const total = lines.length;
      const rev = revision(raw);

      let offsetRaw = Number(args.offset ?? 1);
      if (!Number.isFinite(offsetRaw)) offsetRaw = 1;
      let offset = Math.trunc(offsetRaw);
      if (offset < 0) offset = Math.max(1, total + offset + 1);
      offset = Math.max(1, offset);
      if (offset > total) {
        return err('E_RANGE', `${abs} 只有 ${total} 行，offset=${offset} 超了`, `用 offset=1 或不超过 ${total}`);
      }

      const key = `${abs}|${offset}|${limit}|${maxBytes}`;
      const prev = readMemo.get(key);
      if (!fresh && prev && prev.rev === rev && prev.lines === total) {
        return ok('unchanged', `${abs} 第 ${offset} 行起，共 ${total} 行（revision=${rev}）——内容和上次给的一样，没重发。要再给一遍加 fresh=true`);
      }

      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const shown: string[] = [];
      let used = 0;
      for (let i = 0; i < slice.length; i++) {
        const line = numbered(offset + i, [slice[i]])[0];
        const size = bytes(line) + 1;
        if (shown.length > 0 && used + size > maxBytes) break;
        shown.push(line);
        used += size;
      }
      const last = offset + shown.length - 1;
      const complete = shown.length === slice.length;
      if (complete) {
        readMemo.set(key, { rev, lines: total });
        if (readMemo.size > MEMO_MAX) {
          const oldest = readMemo.keys().next();
          if (!oldest.done) readMemo.delete(oldest.value);
        }
      }
      const bomNote = hasBom ? '（含 UTF-8 BOM，第一行开头的 \uFEFF 就是它）' : '';
      const head = ok('read', `${abs} 第 ${offset}-${last} 行 / 共 ${total} 行，revision=${rev}${bomNote}`);
      const remaining = total - last;
      const tail = remaining > 0
        ? `[next] 还有 ${remaining} 行没给${complete ? `（本次 limit=${limit} 到头了）` : '（字节上限到了）'}，接着读用 offset=${last + 1}`
        : '';
      return [head, ...shown, tail].filter(Boolean).join('\n');
    } catch (e) {
      const message = String((e as Error).message ?? e);
      return err('E_READ', `${abs} 读不到：${message}`, '确认路径是否存在、是否是文本文件');
    }
  }

  // ── ops_write ───────────────────────────────────────────────────────────
  write(args: Record<string, unknown>): string {
    // 双保险：buildTools 已经拦过一次，这里再拦一次，防止 ops_batch 或直接调用绕过。
    const guard = validateArgs('ops_write', args);
    if (guard) return guard;
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) return err('E_INPUT', 'path 不能为空');
    const abs = resolvePath(rawPath);
    if (isDeniedWriteTarget(abs)) {
      return err('E_DENY', `拒绝写系统目录：${abs}`, '换到用户目录或项目目录下');
    }
    const content = args.content as string;
    const mode = String(args.mode ?? 'overwrite').toLowerCase() === 'append' ? 'append' : 'overwrite';
    const expected = typeof args.expectedRevision === 'string' ? args.expectedRevision.trim() : '';
    try {
      mkdirSync(dirname(abs), { recursive: true });
      const before = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
      const currentRev = revision(before);
      if (expected && expected !== currentRev) {
        return err(
          'E_CONFLICT',
          `${abs} 现在不是 expectedRevision=${expected}（当前 revision=${currentRev}）`,
          '先用 ops_read 确认最新内容再写；这次没有任何写入',
        );
      }
      const after = mode === 'append' ? before + content : content;
      atomicWriteFile(abs, after);
      forgetRead(abs);
      return ok(
        'write',
        `${mode === 'append' ? '追加' : '写入'} ${abs}：${bytes(content)} 字节 → 现在 ${bytes(after)} 字节，${after.split('\n').length} 行，revision=${revision(after)}`,
      );
    } catch (e) {
      return err('E_WRITE', `${abs} 写不进去：${String((e as Error).message ?? e)}`, '原子写盘，原文件没被改动', 'none');
    }
  }

  // ── ops_patch ───────────────────────────────────────────────────────────
  /**
   * 精确替换一段或多段原文。
   *
   * 单段走 `old` / `new`；多段走 `edits: [{old,new,all?}]`。多段是**全量预检 + 一次落盘**：
   * 找不到、不唯一、区间重叠都整批拒绝，绝不留下「改了一半」的中间态。
   */
  patch(args: Record<string, unknown>): string {
    const guard = validateArgs('ops_patch', args);
    if (guard) return guard;
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) return err('E_INPUT', 'path 不能为空');
    const abs = resolvePath(rawPath);
    if (isDeniedWriteTarget(abs)) return err('E_DENY', `拒绝写系统目录：${abs}`);

    const editsRaw = args.edits;
    const hasEdits = Array.isArray(editsRaw);
    const hasSingle = args.old !== undefined || args.new !== undefined;
    if (hasEdits && hasSingle) {
      return err('E_INPUT', 'edits 与 old/new 只能二选一', '一次改多处用 edits[]，改一段用 old+new');
    }
    if (!hasEdits) {
      const oldText = args.old;
      const newText = args.new;
      if (typeof oldText !== 'string' || !oldText) {
        return err('E_INPUT', 'old 不能为空', '要删一段就用 old 填那段、new 给空串');
      }
      if (typeof newText !== 'string') {
        return err('E_INPUT', 'new 必须是字符串（删一段就给空串）', 'old 与 new 要成对出现');
      }
      return this.patchOne(abs, oldText, newText, args.all === true, args.expectedRevision);
    }
    const edits = editsRaw as Array<Record<string, unknown>>;
    if (!edits.length) return err('E_INPUT', 'edits 是空数组', '给至少一段，或改用 old/new');
    return this.patchMany(abs, edits, args.expectedRevision);
  }

  /** 读原文并做 CAS 校验；错误直接返回回执，调用方原样抛出即可。 */
  private readForWrite(abs: string, expectedRaw: unknown, who: string): { raw: string } | { error: string } {
    let raw: string;
    try {
      raw = readFileSync(abs, 'utf8');
    } catch (e) {
      return { error: err('E_READ', `${abs} 读不到：${String((e as Error).message ?? e)}`, '先用 ops_read 确认路径') };
    }
    const expected = typeof expectedRaw === 'string' ? expectedRaw.trim() : '';
    if (expected && expected !== revision(raw)) {
      return {
        error: err(
          'E_CONFLICT',
          `${abs} 已经变过（expectedRevision=${expected}，当前 revision=${revision(raw)}）`,
          `${who}没有写入任何东西；先用 ops_read 重新确认最新内容`,
        ),
      };
    }
    return { raw };
  }

  /** 单段替换。 */
  private patchOne(abs: string, oldText: string, newText: string, all: boolean, expected: unknown): string {
    const loaded = this.readForWrite(abs, expected, '这次');
    if ('error' in loaded) return loaded.error;
    const { raw } = loaded;

    const plan = planReplace(raw, oldText, newText);
    if (!plan) return notFoundReport(abs, raw, oldText);
    if (plan.positions.length > 1 && !all) {
      const where = plan.positions.slice(0, 5).map((p) => this.lineOf(raw, p)).join(', ');
      return err(
        'E_AMBIGUOUS',
        `old 在 ${abs} 里出现 ${plan.positions.length} 次（行 ${where}${plan.positions.length > 5 ? ' …' : ''}）`,
        '多带几行上下文让它唯一，或加 all=true 全换',
      );
    }

    const at = plan.positions[0];
    const next = all
      ? raw.split(plan.needle).join(plan.repl)
      : raw.slice(0, at) + plan.repl + raw.slice(at + plan.needle.length);
    const written = this.writePatched(abs, raw, next);
    if (written) return written;

    const times = all ? plan.positions.length : 1;
    const lines: string[] = [
      ok('patch', `${abs} 替换 ${times} 处：${bytes(raw)} → ${bytes(next)} 字节，revision=${revision(next)}`),
    ];
    if (newText === '') lines.push('（删除操作：new 是空串，命中片段已整段删掉）');
    if (plan.adapted) lines.push('（文件是 CRLF 行尾，old 的 LF 已按 `\r\n` 匹配，替换后仍是 CRLF）');
    lines.push(...previewAfter(next, at));
    return lines.join('\n');
  }

  /** 多段替换：全量预检 → 一次原子落盘。 */
  private patchMany(abs: string, edits: Array<Record<string, unknown>>, expected: unknown): string {
    const loaded = this.readForWrite(abs, expected, '这次');
    if ('error' in loaded) return loaded.error;
    const { raw } = loaded;

    const ranges: Array<{ start: number; end: number; repl: string; edit: number; line: number }> = [];
    const summaries: string[] = [];
    let deleting = false;

    for (const [index, edit] of edits.entries()) {
      const oldText = edit?.old;
      const newText = edit?.new;
      const all = edit?.all === true;
      if (typeof oldText !== 'string' || !oldText) {
        return err('E_INPUT', `edits 第 ${index + 1} 项：old 不能为空`, '每项都要 old + new');
      }
      if (typeof newText !== 'string') {
        return err('E_INPUT', `edits 第 ${index + 1} 项：new 必须是字符串`, '删一段就给空串');
      }
      if (newText === '') deleting = true;
      const plan = planReplace(raw, oldText, newText);
      if (!plan) return notFoundReport(abs, raw, oldText, index);
      if (plan.positions.length > 1 && !all) {
        const where = plan.positions.slice(0, 5).map((p) => this.lineOf(raw, p)).join(', ');
        return err(
          'E_AMBIGUOUS',
          `edits 第 ${index + 1} 项的 old 在 ${abs} 里出现 ${plan.positions.length} 次（行 ${where}）`,
          '多带几行上下文让它唯一，或给这一项加 all=true',
        );
      }
      const picked = all ? plan.positions : [plan.positions[0]];
      for (const start of picked) {
        ranges.push({
          start,
          end: start + plan.needle.length,
          repl: plan.repl,
          edit: index,
          line: this.lineOf(raw, start),
        });
      }
      summaries.push(
        `#${index + 1} 第 ${this.lineOf(raw, picked[0])} 行${all ? ` 起共 ${picked.length} 处` : ''}：`
          + `「${oneLine(oldText, 40)}」→「${newText === '' ? '（删除）' : oneLine(newText, 40)}」`,
      );
    }

    // 区间重叠：两段压着改，结果没有定义——整批拒绝，一个字节都不写。
    const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      if (cur.start < prev.end) {
        return err(
          'E_OVERLAP',
          `edits 第 ${prev.edit + 1} 项（第 ${prev.line} 行）与第 ${cur.edit + 1} 项（第 ${cur.line} 行）的替换区间重叠`,
          '把重叠的那段拆开写，或合并成一次替换；这次没有任何写入',
        );
      }
    }

    let next = raw;
    for (const range of sorted.slice().sort((a, b) => b.start - a.start)) {
      next = next.slice(0, range.start) + range.repl + next.slice(range.end);
    }
    const written = this.writePatched(abs, raw, next);
    if (written) return written;

    const lines: string[] = [
      ok('patch', `${abs} ${edits.length} 段替换：${bytes(raw)} → ${bytes(next)} 字节，revision=${revision(next)}`),
      ...summaries.map((text) => `- ${text}`),
    ];
    if (deleting) lines.push('（删除操作：有 new 是空串，对应命中片段已整段删掉）');
    lines.push(...previewAfter(next, sorted[0].start));
    return lines.join('\n');
  }

  /** 原子落盘 + 失效读缓存；失败返回回执（原文件不动）。 */
  private writePatched(abs: string, raw: string, next: string): string | null {
    if (raw === next) return null;
    try {
      atomicWriteFile(abs, next);
    } catch (e) {
      return err('E_WRITE', `${abs} 写不进去：${String((e as Error).message ?? e)}`, '原子写盘，原文件没被改动', 'none');
    }
    forgetRead(abs);
    return null;
  }

  // ── ops_find ────────────────────────────────────────────────────────────
  find(args: Record<string, unknown>): string {
    return this.findCore(args).text;
  }

  /** 找文件/找目录/找内容，同时把命中的绝对路径带出来（batch 的 from 靠它）。 */
  findCore(args: Record<string, unknown>): { text: string; paths: string[] } {
    const L = this.limits();
    const pattern = String(args.pattern ?? '').trim();
    if (!pattern) {
      return { text: err('E_INPUT', 'pattern 不能为空', 'files 模式给 glob，content 模式给正则'), paths: [] };
    }
    const modeRaw = String(args.mode ?? 'content').toLowerCase();
    const mode: FindMode = modeRaw === 'files' ? 'files' : 'content';
    const kindRaw = String(args.kind ?? 'file').toLowerCase();
    const kind: FindKind = kindRaw === 'directory' ? 'directory' : kindRaw === 'all' ? 'all' : 'file';
    const includeHidden = args.includeHidden === true;
    const root = resolvePath(String(args.path ?? '').trim() || homedir());

    // path 可以是单个文件：踩坑现场就是这么用的，以前会静默返回 0 条。
    let single: WalkEntry | null = null;
    try {
      const stat = statSync(root);
      if (stat.isFile()) single = { abs: root, rel: pathBasename(root) };
      else if (!stat.isDirectory()) return { text: err('E_PATH', `${root} 既不是文件也不是目录`), paths: [] };
    } catch {
      return { text: err('E_PATH', `搜索根不存在：${root}`), paths: [] };
    }

    const notes: string[] = [];
    const globsRaw = Array.isArray(args.globs) ? (args.globs as unknown[]).map((g) => String(g)) : [];
    if (single && globsRaw.length) notes.push('[note] path 指向单个文件，已忽略 globs');
    if (single && mode === 'files' && kind !== 'file') {
      notes.push(`[note] path 是单个文件，kind=${kind} 只比对它自己`);
    }
    const includes = globsRaw.filter((g) => !g.startsWith('!')).map(globToRegExp);
    const excludes = globsRaw.filter((g) => g.startsWith('!')).map((g) => globToRegExp(g.slice(1)));
    if (mode === 'files' && includes.length === 0 && !pattern.startsWith('!')) {
      includes.push(globToRegExp(pattern));
    }

    let skip = 0;
    const cursor = String(args.cursor ?? '').trim();
    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as { s?: number };
        skip = Number(decoded.s ?? 0) || 0;
      } catch {
        return {
          text: err('E_CURSOR', `cursor 解析不了：${oneLine(cursor, 40)}`, '不传 cursor 重新搜，或原样回传上一页的 nextCursor'),
          paths: [],
        };
      }
    }

    const maxRaw = Number(args.maxResults ?? L.findResults);
    const maxResults = Number.isFinite(maxRaw)
      ? Math.min(Math.max(Math.trunc(maxRaw), 1), FIND_MAX_RESULTS)
      : L.findResults;
    const ctxRaw = Number(args.context ?? 0);
    const context = Number.isFinite(ctxRaw) ? Math.min(Math.max(Math.trunc(ctxRaw), 0), 10) : 0;
    const sinceParsed = parseSince(args.since);
    if ('error' in sinceParsed) {
      return {
        text: err('E_INPUT', sinceParsed.error, '支持 30m / 2h / 1d / 7d，或 ISO 时间（2026-11-06T00:00:00）'),
        paths: [],
      };
    }

    const query: FindQuery = {
      pattern,
      mode,
      root,
      includes,
      excludes,
      ignoreCase: args.ignoreCase === true,
      maxResults,
      skip,
      context,
      sinceMs: sinceParsed.ms,
      singleFile: Boolean(single),
      kind,
      includeHidden,
    };

    if (single) {
      const only = [single];
      return mode === 'files' ? this.findFiles(only, query, notes) : this.findContent(only, query, notes);
    }
    const scanned = this.walk(root, { wantDirs: mode === 'files' && kind !== 'file', includeHidden });
    if (!includeHidden && scanned.stats.hidden > 0) {
      notes.push(`[note] 已跳过 ${scanned.stats.hidden} 个点开头的隐藏项；要连它一起搜就加 includeHidden=true`);
    }
    return mode === 'files'
      ? this.findFiles(scanned.entries, query, notes)
      : this.findContent(scanned.entries, query, notes, scanned.stats);
  }

  private findFiles(files: WalkEntry[], q: FindQuery, notes: string[] = []): { text: string; paths: string[] } {
    const matcher = q.includes[0] ?? globToRegExp(q.pattern);
    const hits = files.filter((f) => {
      const isDir = f.isDir === true;
      if (q.kind === 'file' && isDir) return false;
      if (q.kind === 'directory' && !isDir) return false;
      const posix = `${f.rel.split(sep).join('/')}${isDir ? '/' : ''}`;
      if (!matcher.test(posix) && !matcher.test(posix.replace(/\/$/, ''))) return false;
      if (q.excludes.some((re) => re.test(posix))) return false;
      if (!q.sinceMs) return true;
      try {
        return statSync(f.abs).mtimeMs >= q.sinceMs;
      } catch {
        return false;
      }
    });
    const page = hits.slice(q.skip, q.skip + q.maxResults);
    const sinceText = q.sinceMs ? `，只看 ${new Date(q.sinceMs).toLocaleString()} 之后的改动` : '';
    const kindText = q.kind === 'file' ? '' : `，kind=${q.kind}`;
    const hiddenText = q.includeHidden ? '，含隐藏项' : '';
    const head = ok(
      'find files',
      `${hits.length} 个条目匹配 ${oneLine(q.pattern, 40)}（扫描 ${files.length} 个条目，根 ${q.root}${kindText}${hiddenText}${sinceText}）`,
    );
    const tail: string[] = [];
    if (!hits.length && q.singleFile) {
      tail.push('[note] path 指向单个文件而非目录；files 模式比的是文件名/相对路径，搜内容请用 mode=content');
    }
    if (q.skip + page.length < hits.length) {
      const nextCursor = Buffer.from(JSON.stringify({ s: q.skip + page.length }), 'utf8').toString('base64');
      tail.push(`[next] 还有 ${hits.length - q.skip - page.length} 个，用 cursor=${nextCursor}`);
    }
    if (files.length >= SCAN_MAX_FILES) {
      tail.push(`[note] 扫描在 ${SCAN_MAX_FILES} 个条目处停了，结果不是全部；缩小 path 或加 globs 再搜`);
    }
    return {
      text: [head, ...notes, ...page.map((h) => `${h.rel}${h.isDir ? '/' : ''}`), ...tail].join('\n'),
      paths: page.map((h) => join(q.root, h.rel)),
    };
  }

  /**
   * 内容搜索。
   *
   * `matchIndex`（全局命中序号，管 skip / 分页）和 `outputLines`（实际输出的行，含上下文与 `--`）
   * 是两件事——以前混在一起，导致第二页永远空、带 context 时条数还错。
   */
  private findContent(
    files: WalkEntry[],
    q: FindQuery,
    notes: string[] = [],
    stats?: WalkStats,
  ): { text: string; paths: string[] } {
    let re: RegExp;
    try {
      re = new RegExp(q.pattern, q.ignoreCase ? 'i' : '');
    } catch (e) {
      return {
        text: err('E_REGEX', `正则不合法：${String((e as Error).message)}`, '转义特殊字符，或先按 files 模式定位文件'),
        paths: [],
      };
    }

    const out: string[] = [];
    const hitFiles: string[] = [];
    const skipped = { tooLarge: 0, binary: 0, unreadable: 0, samples: [] as string[] };
    let scanned = 0;
    let matchIndex = 0;
    let pageMatches = 0;
    let capped = false;
    const perFile = q.singleFile ? Number.POSITIVE_INFINITY : MATCHES_PER_FILE;

    const noteSkip = (kind: 'tooLarge' | 'binary' | 'unreadable', abs: string): void => {
      skipped[kind] += 1;
      if (skipped.samples.length < 3) skipped.samples.push(abs);
    };

    outer: for (const entry of files) {
      if (entry.isDir) continue;
      const posix = entry.rel.split(sep).join('/');
      if (q.excludes.some((x) => x.test(posix))) continue;
      if (q.includes.length && !q.includes.some((x) => x.test(posix))) continue;
      scanned += 1;
      let text: string;
      try {
        const stat = statSync(entry.abs);
        if (!stat.isFile()) continue;
        if (stat.size > SCAN_MAX_FILE_BYTES) {
          noteSkip('tooLarge', entry.abs);
          continue;
        }
        if (q.sinceMs && stat.mtimeMs < q.sinceMs) continue;
        const raw = readFileSync(entry.abs);
        if (raw.subarray(0, 8192).includes(0)) {
          noteSkip('binary', entry.abs);
          continue;
        }
        text = raw.toString('utf8');
      } catch {
        noteSkip('unreadable', entry.abs);
        continue;
      }
      const lines = text.split(/\r?\n/);
      let inFile = 0;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        matchIndex += 1;
        if (matchIndex <= q.skip) {
          inFile += 1;
          if (inFile >= perFile) break;
          continue;
        }
        if (pageMatches >= q.maxResults) {
          capped = true;
          break outer;
        }
        pageMatches += 1;
        inFile += 1;
        if (q.context > 0) {
          const from = Math.max(0, i - q.context);
          const to = Math.min(lines.length - 1, i + q.context);
          for (let j = from; j <= to; j++) {
            out.push(`${entry.rel}:${j + 1}${j === i ? '>' : ' '}${oneLine(lines[j], 160)}`);
          }
          out.push('--');
        } else {
          out.push(`${entry.rel}:${i + 1}: ${oneLine(lines[i], 160)}`);
        }
        if (inFile >= perFile) break;
      }
      if (inFile > 0 && !hitFiles.includes(entry.abs)) hitFiles.push(entry.abs);
    }

    const sinceText = q.sinceMs ? `，只看 ${new Date(q.sinceMs).toLocaleString()} 之后改动过的` : '';
    const head = ok(
      'find content',
      `${pageMatches} 条命中 ${oneLine(q.pattern, 40)}（本页；文件 ${hitFiles.length} 个，扫描 ${scanned} 个文件`
        + `${q.context ? `，每条带 ±${q.context} 行上下文` : ''}${q.includeHidden ? '，含隐藏项' : ''}${sinceText}）`,
    );
    const tail: string[] = [];
    if (capped) {
      const nextCursor = Buffer.from(JSON.stringify({ s: q.skip + pageMatches }), 'utf8').toString('base64');
      tail.push(`[next] 还有更多命中，用 cursor=${nextCursor} 接着翻`);
      if (!q.singleFile) tail.push(`[note] 结果是分页的，不是全部；每个文件最多给 ${MATCHES_PER_FILE} 条`);
    }
    const skippedTotal = skipped.tooLarge + skipped.binary + skipped.unreadable
      + (stats?.unreadableDirs ?? 0) + (stats?.symlinks ?? 0) + (stats?.depthCapped ?? 0);
    if (skippedTotal > 0) {
      const bits: string[] = [];
      if (skipped.tooLarge) bits.push(`超大文件 ${skipped.tooLarge}`);
      if (skipped.binary) bits.push(`二进制 ${skipped.binary}`);
      if (skipped.unreadable) bits.push(`读不到 ${skipped.unreadable}`);
      if (stats?.unreadableDirs) bits.push(`无权限目录 ${stats.unreadableDirs}`);
      if (stats?.symlinks) bits.push(`符号链接/联接 ${stats.symlinks}`);
      if (stats?.depthCapped) bits.push(`超过深度 ${stats.depthCapped}`);
      const samples = [...skipped.samples, ...(stats?.unreadableSamples ?? []), ...(stats?.symlinkSamples ?? [])].slice(0, 3);
      tail.push(`[note] 扫描有跳过：${bits.join('、')}${samples.length ? `；例如 ${samples.join(' / ')}` : ''}`);
    }
    if (stats?.fileCapped || files.length >= SCAN_MAX_FILES) {
      tail.push(`[note] 扫描在 ${SCAN_MAX_FILES} 个条目处停了，结果不是全部`);
    }
    const body = out.length ? out : [tail.join('\n') || '[next] 换个关键词，或把 mode 改成 files 先看目录里有什么'];
    return {
      text: [head, ...notes, ...body, ...(out.length ? tail : [])].join('\n'),
      paths: [...new Set(hitFiles)],
    };
  }

  /**
   * 遍历目录收集条目。
   *
   * 跳过的东西必须计数：以前 `catch { continue }` 会把无权限目录、单文件路径、Windows
   * Junction（`isDirectory()` 与 `isFile()` 都是 false）全都静默吞掉，回执却像「扫完了」。
   * 目录条目只在 `wantDirs`（mode=files 且 kind≠file）时才收，免得 content 模式白跑。
   */
  private walk(root: string, opts: { wantDirs: boolean; includeHidden: boolean }): { entries: WalkEntry[]; stats: WalkStats } {
    const { wantDirs, includeHidden } = opts;
    const entries: WalkEntry[] = [];
    const stats: WalkStats = {
      unreadableDirs: 0,
      unreadableSamples: [],
      symlinks: 0,
      symlinkSamples: [],
      depthCapped: 0,
      fileCapped: 0,
      hidden: 0,
    };
    const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    while (stack.length) {
      if (entries.length >= SCAN_MAX_FILES) {
        stats.fileCapped = 1;
        break;
      }
      const { dir, depth } = stack.pop()!;
      let listed;
      try {
        listed = readdirSync(dir, { withFileTypes: true });
      } catch {
        stats.unreadableDirs += 1;
        if (stats.unreadableSamples.length < 2) stats.unreadableSamples.push(dir);
        continue;
      }
      for (const entry of listed) {
        if (entries.length >= SCAN_MAX_FILES) {
          stats.fileCapped = 1;
          break;
        }
        const abs = join(dir, entry.name);
        const rel = relative(root, abs) || pathBasename(abs);
        if (entry.isSymbolicLink()) {
          stats.symlinks += 1;
          if (stats.symlinkSamples.length < 2) stats.symlinkSamples.push(abs);
          continue;
        }
        const isDir = entry.isDirectory();
        if (!isDir && !entry.isFile()) continue;
        if (!includeHidden && entry.name.startsWith('.')) {
          stats.hidden += 1;
          continue;
        }
        if (isDir) {
          if (DEFAULT_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
          if (wantDirs) entries.push({ abs, rel, isDir: true });
          if (depth + 1 > SCAN_MAX_DEPTH) {
            stats.depthCapped += 1;
            continue;
          }
          stack.push({ dir: abs, depth: depth + 1 });
          continue;
        }
        entries.push({ abs, rel });
      }
    }
    return { entries, stats };
  }

  // ── ops_sh ──────────────────────────────────────────────────────────────
  /**
   * 跑一条 shell 命令或脚本：Windows 默认 PowerShell，macOS / Linux 默认 bash（回退 /bin/sh）。
   *
   * 引擎由面板 `sh.shell` 决定（Windows 上 auto 优先 pwsh 7：中文/JSON 才不乱；powershell 只当逃生口）。
   * 回执首行标引擎，排障时一眼看出走的是哪一档；超时一律 E_TIMEOUT 并杀整棵进程树。
   */
  async sh(args: Record<string, unknown>): Promise<string> {
    const command = String(args.command ?? '');
    const scriptPath = String(args.scriptPath ?? '').trim();
    if (!command.trim() && !scriptPath) {
      return err('E_INPUT', 'command 和 scriptPath 至少给一个', '短命令用 command，长脚本先 ops_write 写成 .ps1 / .sh 再给 scriptPath');
    }
    const timeoutRaw = Number(args.timeoutMs ?? 60_000);
    const timeout = Number.isFinite(timeoutRaw) ? Math.min(Math.max(timeoutRaw, 1_000), 300_000) : 60_000;

    const cwdRaw = String(args.cwd ?? '').trim();
    let cwd: string | undefined;
    if (cwdRaw) {
      cwd = resolvePath(cwdRaw);
      try {
        if (!statSync(cwd).isDirectory()) {
          return err('E_PATH', `cwd 不是目录：${cwd}`, '换成存在的目录绝对路径');
        }
      } catch {
        return err('E_PATH', `cwd 不存在：${cwd}`, '换成存在的目录绝对路径');
      }
    }

    // filter 先解析：正则不合法就别启动进程了，省得白跑一遍。
    const filterRaw = String(args.filter ?? '').trim();
    let filterRe: RegExp | null = null;
    if (filterRaw) {
      try {
        filterRe = new RegExp(filterRaw, 'i');
      } catch (e) {
        return err('E_REGEX', `filter 正则不合法：${String((e as Error).message)}`, '转义特殊字符，或先去掉 filter 看全量输出');
      }
    }
    const ctxRaw = Number(args.filterContext ?? 0);
    const filterContext = Number.isFinite(ctxRaw) ? Math.min(Math.max(Math.trunc(ctxRaw), 0), 20) : 0;

    const L = this.limits();
    const limit = (s: string): string => {
      const { text, omitted } = headTail(s, L.shHead, L.shTail);
      return omitted ? text : clip(text, 6_000).text;
    };

    const notes: string[] = [];

    const applyFilter = (raw: string, label: string): string => {
      if (!filterRe || !raw) return limit(raw);
      const lines = raw.replace(/\r\n/g, '\n').split('\n');
      const matched: number[] = [];
      for (let i = 0; i < lines.length; i++) if (filterRe.test(lines[i])) matched.push(i);
      if (!matched.length) {
        notes.push(`[filter] ${label} 没有一行匹配 /${filterRaw}/（共 ${lines.length} 行）；建议去掉 filter 再看`);
        return '';
      }
      const keep = new Set<number>();
      for (const i of matched) {
        for (let j = Math.max(0, i - filterContext); j <= Math.min(lines.length - 1, i + filterContext); j++) keep.add(j);
      }
      const picked = [...keep].sort((a, b) => a - b).map((i) => (matched.includes(i) ? '>' : ' ') + lines[i]);
      notes.push(`[filter] ${label} 命中 ${matched.length} 行 / 共 ${lines.length} 行`);
      return limit(picked.join('\n'));
    };

    const pickedEngine = resolveEngine(L.shShell);
    if ('error' in pickedEngine) return pickedEngine.error;
    const engine = pickedEngine.engine;
    const label = engine.label;

    // 脚本扩展名和引擎家族要对得上：否则报错比跑一半更清楚。
    if (scriptPath && engine.family === 'posix' && looksPowerShellScript(scriptPath)) {
      return err(
        'E_INPUT',
        `.ps1 脚本需要 PowerShell 引擎，当前用的是 ${label}`,
        '把面板「命令引擎」切成 auto / pwsh；或把脚本改写成 .sh 再跑',
      );
    }

    const run = await runShell({
      engine,
      body: scriptPath ? undefined : command,
      scriptPath: scriptPath || undefined,
      cwd,
      timeoutMs: timeout,
    });

    if (run.spawnError) {
      return err(
        'E_SPAWN',
        run.spawnError,
        engine.family === 'posix'
          ? '把面板「命令引擎」切成 auto/bash 再试；或确认 bash、/bin/sh 可用'
          : '把面板「命令引擎」切成 auto/powershell 再试；或确认 PATH 里有 pwsh/powershell',
      );
    }

    const stdoutText = applyFilter(run.stdout, 'stdout');
    // 5.1 的 stderr 可能整段是 `#< CLIXML …`，先把真正的错误条目捞出来再过滤。
    const stderrRaw = cleanEngineStderr(run.stderr);
    const stderrText = applyFilter(stderrRaw, 'stderr');
    const truncatedNote = run.truncated ? '[note] 输出超过 8 MB，只留了前一段' : '';

    if (run.timedOut) {
      return [
        `[err E_TIMEOUT] 命令超时：${timeout} ms 到点（${label}）`
          + (run.killedTree
            ? (process.platform === 'win32'
              ? '，已 taskkill /pid <pid> /t /f 杀掉整棵进程树'
              : '，已向进程组发送 SIGKILL 清理整棵进程树')
            : '，进程树清理结果未知'),
        `[elapsed] ${run.elapsedMs} ms`,
        '[note] 下面是超时之前已经收到的输出，命令并没有跑完',
        ...notes,
        truncatedNote,
        stdoutText ? `[stdout]\n${stdoutText}` : '',
        stderrText ? `[stderr]\n${stderrText}` : '',
      ].filter(Boolean).join('\n');
    }

    if (run.code === 0) {
      return [
        ok('sh', `退出码 0（${label}）${scriptPath ? `（${pathBasename(scriptPath)}）` : ''}`),
        ...notes,
        truncatedNote,
        stdoutText ? `[stdout]\n${stdoutText}` : '',
        stderrText ? `[stderr]\n${stderrText}` : '',
      ].filter(Boolean).join('\n');
    }

    // 非零退出：报真实退出码/信号，不再把 `Command failed: …` 原文塞进正文。
    const failure = run.code === null ? `被信号 ${run.signal ?? '?'} 杀掉` : `退出码 ${run.code}`;
    const effect = scriptPath || !looksReadOnly(command) ? 'unknown' : 'none';
    const errLines = stderrRaw.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim());
    const parts = [err('E_EXIT', `${failure}（${label}）`, undefined, effect), ...notes];
    if (errLines.length) parts.push(`[stderr 末尾]\n${errLines.slice(-3).join('\n')}`);
    if (run.stdout) parts.push(`[stdout]\n${stdoutText}`);
    if (errLines.length > 3) parts.push(`[stderr 全文]\n${stderrText}`);
    if (!run.stdout && !errLines.length) {
      parts.push(
        engine.family === 'posix'
          ? "[next] 命令没产出任何输出；先跑一条 echo ok 验证通道"
          : '[next] 命令没产出任何输出；先跑一条 Write-Output ok 验证通道',
      );
    }
    return parts.join('\n');
  }

  // ── ops_tree ────────────────────────────────────────────────────────────
  tree(args: Record<string, unknown>): string {
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) return err('E_INPUT', 'path 不能为空', '给一个目录绝对路径');
    const root = resolvePath(rawPath);
    if (!existsSync(root)) return err('E_PATH', `目录不存在：${root}`);
    const depthRaw = Number(args.depth ?? 2);
    const depth = Number.isFinite(depthRaw) ? Math.min(Math.max(Math.trunc(depthRaw), 1), 6) : 2;
    const maxRaw = Number(args.maxEntries ?? 200);
    const maxEntries = Number.isFinite(maxRaw) ? Math.min(Math.max(Math.trunc(maxRaw), 10), 1000) : 200;

    const lines: string[] = [];
    let folded = 0;
    let dirs = 0;
    let files = 0;
    let links = 0;

    const walk = (dir: string, level: number, prefix: string): void => {
      if (lines.length >= maxEntries) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        lines.push(`${prefix}（读不到）`);
        return;
      }
      const visible = entries
        .filter((e) => !DEFAULT_SKIP_DIRS.has(e.name.toLowerCase()))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const hidden = entries.length - visible.length;
      for (const entry of visible) {
        if (lines.length >= maxEntries) {
          folded += 1;
          continue;
        }
        // Junction / Symlink：`isDirectory()` 与 `isFile()` 都是 false，不单列就会被当成文件。
        if (entry.isSymbolicLink()) {
          links += 1;
          lines.push(`${prefix}🔗 ${entry.name}`);
          continue;
        }
        const isDir = entry.isDirectory();
        if (isDir) dirs += 1;
        else files += 1;
        lines.push(`${prefix}${isDir ? '📁' : '· '} ${entry.name}`);
        if (isDir && level < depth) walk(join(dir, entry.name), level + 1, `${prefix}  `);
      }
      if (hidden > 0) lines.push(`${prefix}（跳过 ${hidden} 个依赖/缓存目录）`);
    };

    walk(root, 1, '');
    const linkText = links ? ` / 链接 ${links}` : '';
    const head = ok('tree', `${root}（深度 ${depth}，目录 ${dirs} / 文件 ${files}${linkText}）`);
    const tail: string[] = [];
    if (links) tail.push('[note] 🔗 是符号链接/Junction：不跟进去，免得环路或跨盘反复展开');
    if (folded > 0) tail.push(`[note] 还有 ${folded} 项没列（maxEntries=${maxEntries}）；加 depth 或直接 ops_find 定位`);
    return [head, ...lines, ...tail].join('\n');
  }

  // ── ops_batch ───────────────────────────────────────────────────────────
  /**
   * 一轮里顺序做多件事。执行顺序：finds → reads → patches → writes → shells。
   *
   * 传值：
   * - `reads[i].from = 1`：把第 1 个 finds 找到的文件各读一次（`from: "prev"` = 上一个 finds）；
   * - 字符串里的 `$1` / `$prev`：替换成对应步骤产出的路径；不唯一就报错，不猜；
   * - 想写字面量 `$1`（PowerShell 的位置参数）就写 `$$1`，不会被当引用替换。
   */
  async batch(args: Record<string, unknown>): Promise<string> {
    const reads = Array.isArray(args.reads) ? (args.reads as Record<string, unknown>[]) : [];
    const patches = Array.isArray(args.patches) ? (args.patches as Record<string, unknown>[]) : [];
    const writes = Array.isArray(args.writes) ? (args.writes as Record<string, unknown>[]) : [];
    const finds = Array.isArray(args.finds) ? (args.finds as Record<string, unknown>[]) : [];
    const shells = Array.isArray(args.shells) ? (args.shells as Record<string, unknown>[]) : [];

    if (!reads.length && !patches.length && !writes.length && !finds.length && !shells.length) {
      return err('E_INPUT', 'reads / patches / writes / finds / shells 都是空的', '至少给一项；单件事直接用对应工具');
    }

    const sections: string[] = [];
    const counts = { read: 0, patch: 0, write: 0, find: 0, sh: 0, failed: 0, expanded: 0 };
    const perItem = 1_000;

    const push = (label: string, out: string): void => {
      if (out.startsWith('[err')) counts.failed += 1;
      sections.push(`— ${label}\n${clip(out, perItem).text}`);
    };

    const findPaths: string[][] = [];
    let lastPaths: string[] = [];

    /** `$$` 是字面量 `$`，先藏起来再替换，免得 PowerShell 的 `$1` 被误伤。 */
    const ESCAPED_DOLLAR = '\u0001';

    /** 把 $N / $prev 换成路径；不唯一或没有就返回错误文案。 */
    const substitute = (value: string, label: string): { text: string } | { error: string } => {
      const guarded = value.split('$$').join(ESCAPED_DOLLAR);
      const restore = (text: string): string => text.split(ESCAPED_DOLLAR).join('$');
      const m = /\$(prev|\d+)/.exec(guarded);
      if (!m) return { text: restore(guarded) };
      const key = m[1];
      const list = key === 'prev' ? lastPaths : (findPaths[Number(key) - 1] ?? []);
      if (!list.length) {
        return { error: `${label}：$${key} 没有可用路径（${key === 'prev' ? '上一步没产出路径' : `第 ${key} 个 finds 没找到文件`}）` };
      }
      if (list.length > 1) {
        return { error: `${label}：$${key} 产出 ${list.length} 个路径，单独引用不明确；用 reads.from 批量处理` };
      }
      return { text: restore(guarded.split(m[0]).join(list[0])) };
    };

    /** 子项过一遍 schema：错传名/类型不对就整项失败，不带病执行（edits / expectedRevision 原样透传）。 */
    const checked = (resolved: Record<string, unknown>, tool: string, extra: readonly string[] = []): Record<string, unknown> | string => {
      const guard = validateArgs(tool, resolved, extra);
      return guard ?? resolved;
    };

    const resolveItem = (item: Record<string, unknown>, label: string): Record<string, unknown> | string => {
      const out: Record<string, unknown> = { ...item };
      delete out.from;
      for (const field of ['path', 'cwd', 'pattern', 'command']) {
        const raw = out[field];
        if (typeof raw !== 'string') continue;
        const sub = substitute(raw, label);
        if ('error' in sub) return sub.error;
        out[field] = sub.text;
      }
      return out;
    };

    /** resolveItem + schema 校验 + 统一取错文案（子项里已经带了 [err …] 就别再包一层）。 */
    const prepare = (
      item: Record<string, unknown>,
      label: string,
      tool: string,
      extra: readonly string[] = [],
    ): Record<string, unknown> | string => {
      const resolved = resolveItem(item, label);
      if (typeof resolved === 'string') return resolved;
      return checked(resolved, tool, extra);
    };

    const failText = (message: string): string => (message.startsWith('[err') ? message : err('E_BATCH_REF', message));

    // 1) finds
    for (const [i, item] of finds.entries()) {
      const label = `find #${i + 1} ${oneLine(String(item.pattern ?? ''), 60)}`;
      const resolved = prepare(item, label, 'ops_find');
      if (typeof resolved === 'string') {
        push(label, failText(resolved));
        findPaths.push([]);
        lastPaths = [];
        continue;
      }
      counts.find += 1;
      const result = this.findCore(resolved);
      push(label, result.text);
      findPaths.push(result.paths);
      lastPaths = result.paths;
    }

    // 2) reads（支持 from）
    const planned: Array<{ item: Record<string, unknown>; label: string }> = [];
    for (const [i, item] of reads.entries()) {
      if (item.from === undefined) {
        planned.push({ item, label: `read #${i + 1} ${oneLine(String(item.path ?? ''), 60)}` });
        continue;
      }
      const ref = String(item.from).replace('$', '').trim();
      const list = ref === 'prev' ? lastPaths : (findPaths[Number(ref) - 1] ?? []);
      if (!list.length) {
        push(
          `read #${i + 1} from=${ref}`,
          err('E_BATCH_REF', `from=${item.from} 没有可用路径`, '确认那个 finds 找到了文件，或改成显式 path'),
        );
        continue;
      }
      for (const [j, pathValue] of list.slice(0, 20).entries()) {
        counts.expanded += 1;
        planned.push({ item: { ...item, path: pathValue, from: undefined }, label: `read #${i + 1}.${j + 1} ${pathValue}` });
      }
    }
    for (const step of planned) {
      counts.read += 1;
      const resolved = prepare(step.item, step.label, 'ops_read');
      push(step.label, typeof resolved === 'string' ? failText(resolved) : this.read(resolved));
    }

    // 3) patches / writes / shells
    for (const [i, item] of patches.entries()) {
      const label = `patch #${i + 1} ${oneLine(String(item.path ?? ''), 60)}`;
      const resolved = prepare(item, label, 'ops_patch');
      counts.patch += 1;
      push(label, typeof resolved === 'string' ? failText(resolved) : this.patch(resolved));
    }
    for (const [i, item] of writes.entries()) {
      const label = `write #${i + 1} ${oneLine(String(item.path ?? ''), 60)}`;
      const resolved = prepare(item, label, 'ops_write');
      counts.write += 1;
      push(label, typeof resolved === 'string' ? failText(resolved) : this.write(resolved));
    }
    for (const [i, item] of shells.entries()) {
      const label = `sh #${i + 1} ${oneLine(String(item.command ?? ''), 60)}`;
      const resolved = prepare(item, label, 'ops_sh');
      counts.sh += 1;
      push(label, typeof resolved === 'string' ? failText(resolved) : await this.sh(resolved));
    }

    // 失败步已经计入各自的分类，不再单独加一遍，否则总步数会翻。
    const total = counts.read + counts.patch + counts.write + counts.find + counts.sh;
    const head = ok(
      'batch',
      `${total} 步：找 ${counts.find} · 读 ${counts.read} · 改 ${counts.patch} · 写 ${counts.write} · 命令 ${counts.sh}`
        + (counts.expanded ? ` · 由 from 展开 ${counts.expanded} 次读` : '')
        + (counts.failed ? ` · 其中失败 ${counts.failed}` : ''),
    );
    const merged = [head, ...sections].join('\n\n');
    const { text, truncated } = clip(merged, 10_000);
    return truncated ? `${text}\n[next] 批次输出被截断了：拆成两次 ops_batch，或用单工具缩小范围` : text;
  }

  private lineOf(text: string, index: number): number {
    let line = 1;
    for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line += 1;
    return line;
  }
}

// ── 改写与扫描用的小工具（模块级，供上面的方法复用）──────────────────────────

type Eol = '\r\n' | '\n';

interface ReplacePlan {
  /** 实际拿去找的原文（CRLF 文件上可能是 old 的 CRLF 版本）。 */
  needle: string;
  repl: string;
  positions: number[];
  eol: Eol;
  /** old 的行尾和文件不一致，已按文件行尾适配过。 */
  adapted: boolean;
}

interface WalkStats {
  unreadableDirs: number;
  unreadableSamples: string[];
  symlinks: number;
  symlinkSamples: string[];
  depthCapped: number;
  /** 命中 SCAN_MAX_FILES 提前停下（1 = 是）。 */
  fileCapped: number;
  /** includeHidden=false 时被跳过的点开头条目数。 */
  hidden: number;
}

function eolOf(text: string): Eol {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

function toLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** 全部出现位置；最多记 201 个（够判「唯一 / 多处」了）。 */
function positionsOf(hay: string, needle: string): number[] {
  const found: number[] = [];
  if (!needle) return found;
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    found.push(at);
    from = at + needle.length;
    if (found.length > 200) break;
  }
  return found;
}

/**
 * 找出实际该替换哪一版原文。
 *
 * Windows 文件几乎都是 CRLF，而模型从 ops_read 看到的换行已被归一成 LF，
 * 所以多行 `old` 直接找必然落空。这里按文件主导行尾补一版再找，命中后新文也换成同样的行尾——
 * 绝不把 CRLF 文件改成混合行尾。
 */
function planReplace(raw: string, oldText: string, newText: string): ReplacePlan | null {
  const eol = eolOf(raw);
  const attempts: Array<{ needle: string; repl: string; adapted: boolean }> = [
    { needle: oldText, repl: newText, adapted: false },
  ];
  if (oldText.includes('\n') || oldText.includes('\r')) {
    if (eol === '\r\n' && !oldText.includes('\r')) {
      attempts.push({ needle: toCrlf(oldText), repl: toCrlf(newText), adapted: true });
    }
    if (eol === '\n' && oldText.includes('\r')) {
      attempts.push({ needle: toLf(oldText), repl: toLf(newText), adapted: true });
    }
  }
  for (const attempt of attempts) {
    const positions = positionsOf(raw, attempt.needle);
    if (positions.length) return { ...attempt, positions, eol };
  }
  return null;
}

/** 索引落在第几行（1 起）。 */
function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line += 1;
  return line;
}

/** 行列位置（1 起）。 */
function lineCol(text: string, index: number): { line: number; col: number } {
  let line = 1;
  let col = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
  }
  return { line, col };
}

/**
 * `E_NOTFOUND` 的诊断：给出最接近的文件原文行（可见空白）+ 首个差异位置。
 *
 * 踩坑现场是「old 少了行尾两个空格」，旧回执只回显调用方自己的 old、还顺手把空白压掉了，
 * 于是模型只能盲改。这里把文件真实的样子、以及差在哪一行哪一列都摊出来。
 */
function notFoundReport(abs: string, raw: string, oldText: string, editIndex?: number): string {
  const what = typeof editIndex === 'number' ? `edits 第 ${editIndex + 1} 项的 old` : 'old';
  const parts: string[] = [`[err E_NOTFOUND] ${abs} 里找不到 ${what} 原文（${oneLine(oldText, 60)}）`];
  const rawLines = raw.split(/\r?\n/);
  const anchorLine = oldText.split(/\r?\n/).find((line) => line.trim()) ?? '';
  const anchor = anchorLine.trim();
  let hit = -1;
  if (anchor) {
    hit = rawLines.findIndex((line) => line.trim() === anchor);
    if (hit < 0) hit = rawLines.findIndex((line) => line.includes(anchor));
  }
  if (hit >= 0) {
    const from = Math.max(0, hit - 1);
    const to = Math.min(rawLines.length - 1, hit + 1);
    parts.push(`[nearest] 第 ${from + 1}-${to + 1} 行最接近（␠=行尾空格 ⇥=Tab ␍=孤立 CR ⏎=换行）：`);
    for (let i = from; i <= to; i++) parts.push(`  ${i + 1}| ${visualizeWhitespace(rawLines[i])}`);
    const diff = firstDifference(oldText, rawLines.slice(hit).join('\n'));
    if (diff) parts.push(`[diff] ${diff}`);
  } else {
    parts.push('[nearest] 文件里没有和 old 首行相近的行，可能改错文件了');
  }
  parts.push('[next] 用 ops_read 看原文，或 ops_find 搜关键词；old 必须逐字一致（缩进、行尾空格、换行都算）');
  return parts.join('\n');
}

/** 首个差异位置，例如「第 1 行第 13 列起不一致：文件是「␠」，old 是「⏎」」。 */
function firstDifference(oldText: string, actual: string): string {
  const a = toLf(oldText);
  const b = toLf(actual);
  const span = Math.min(a.length, b.length);
  for (let i = 0; i < span; i++) {
    if (a[i] === b[i]) continue;
    const { line, col } = lineCol(a, i);
    return `第 ${line} 行第 ${col} 列起不一致：文件是「${visualizeWhitespace(b[i])}」，old 是「${visualizeWhitespace(a[i])}」`;
  }
  if (a.length !== b.length) {
    return `old 和文件在这段之后长短不一（old ${a.length} 字，文件对应位置 ${b.length} 字）——多半是行尾空白或缩进多了/少了`;
  }
  return '';
}

/**
 * 只读命令的保守识别：命中就不标 `[effect unknown]`，免得把「读一眼」也说成可能有副作用。
 *
 * 只要出现重定向、写文件类 cmdlet、包管理器、git 写操作，一律当有副作用（宁可多标不漏标）。
 */
const WRITE_HINTS = /(?<![\d*])>(?!&)|\b(Set-Content|Add-Content|Out-File|Remove-Item|New-Item|Move-Item|Copy-Item|Rename-Item|Set-Item|Set-ItemProperty|Start-Process|Invoke-Expression)\b|\b(npm|npx|pnpm|yarn)\b|\bgit\s+(add|commit|push|merge|rebase|reset|checkout|clean|stash|apply)\b|Install-|\b(tee|rm|rmdir|mv|cp|ln|chmod|chown|mkdir|touch|truncate|dd)\b|\bsed\s+-i|\b(>>|:>)\s*\S/i;
const READ_HINTS = /\b(Get-Content|Select-String|Test-Path|Get-Item|Get-ChildItem|Get-Location|Resolve-Path|Write-Output|Write-Host)\b|\bnode\s+--check\b|\btsc\s+--noEmit\b|\bgit\s+(status|diff|log|show|rev-parse|branch|remote)\b|\b(ls|cat|head|tail|grep|rg|find|which|whereis|pwd|uname|wc|stat|file|du|df|sort|uniq|sa?ed|awk|jq|printenv|id|whoami|env|echo)\b/i;

function looksReadOnly(command: string): boolean {
  const text = String(command ?? '').trim();
  if (!text) return false;
  if (WRITE_HINTS.test(text)) return false;
  return READ_HINTS.test(text);
}


/** 成功回执里的「改完这几行长什么样」：改动位置起最多 3 行。 */
function previewAfter(next: string, at: number): string[] {
  const startLine = lineAt(next, at);
  const preview = next.split(/\r?\n/).slice(startLine - 1, startLine - 1 + 3);
  if (!preview.length) return [];
  const out = [`[after] 第 ${startLine} 行起：`];
  for (const [i, text] of preview.entries()) out.push(`  ${startLine + i}| ${oneLine(text, 160)}`);
  return out;
}
