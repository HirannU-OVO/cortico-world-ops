/** 路径工具：展开 ~ 与 %VAR%、判定系统目录。ops / git / net 共用。 */
import { homedir } from 'node:os';
import { normalize, posix, resolve, sep } from 'node:path';

/** 展开 ~ 与 %VAR%，统一成绝对路径。 */
export function resolvePath(input: string): string {
  let p = String(input ?? '').trim();
  if (!p) return p;
  p = p.replace(/^~(?=$|[\\/])/, homedir());
  // Windows 的 %VAR%
  p = p.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole);
  // POSIX 的 $VAR / ${VAR}：只在环境里确有值时替换，避免误伤带 $ 的字面文件名
  p = p.replace(/\$(\w+)|\$\{([^}]+)\}/g, (whole, bare: string | undefined, braced: string | undefined) => {
    const name = bare ?? braced ?? '';
    const value = process.env[name];
    return value === undefined ? whole : value;
  });
  return normalize(resolve(p));
}

/**
 * POSIX 侧要拒绝写入的系统目录（Linux 与 macOS 合并成一张表）。
 *
 * 只列真正属于系统的目录，刻意**不拦**这些常见写入目标：
 * `/Users`、`/home`、`/tmp`、`/private/tmp`、`/var/folders`、`/opt/homebrew`、`/usr/local`（Homebrew）、
 * 以及项目目录。`/usr` 只挡具体的 bin / sbin / lib，不整目录挡，否则 Homebrew 的 `/usr/local` 会被误伤。
 */
export const POSIX_DENIED_ROOTS: readonly string[] = [
  '/', // 只挡根目录本身，不像前缀那样挡一切
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/etc',
  '/private/etc', // macOS 上 /etc 的实体路径
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/lib64',
  '/usr/libexec',
  '/System',
  '/System/Library',
  '/Library/LaunchAgents',
  '/Library/LaunchDaemons',
];

/**
 * Windows 侧要拒绝写入的系统目录：环境变量给的那些 + 兜底 `c:\windows`。
 * 表是运行时算出来的，单测可以直接拿它断言内容。
 */
export function windowsDeniedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.SystemRoot, env.ProgramFiles, env['ProgramFiles(x86)'], 'c:\\windows']
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => v.replace(/[\\/]+$/, ''));
}

/**
 * 边界判定：等于 root，或落在 `root + 分隔符` 之下。
 * 所以 `/etc` 会挡 `/etc/passwd`，但 `/etcx` 不算（必须按分隔符切，不能裸前缀匹配）。
 */
function within(target: string, root: string, separator: string): boolean {
  const base = root.length > 1 ? root.replace(/[\\/]+$/, '') : root;
  if (base === '/' || base === '\\') return target === base;
  return target === base || target.startsWith(`${base}${separator}`);
}

/**
 * 按指定平台判定（纯函数）：不读 process.platform，方便单测直接覆盖三个平台。
 *
 * macOS 默认文件系统大小写不敏感，比较时统一转小写；Linux 保持原样（大小写敏感）。
 */
export function isDeniedWriteTargetOn(abs: string, platform: string): boolean {
  const raw = String(abs ?? '');
  if (!raw) return false;
  if (platform === 'win32') {
    const target = normalize(raw).toLowerCase();
    return windowsDeniedRoots().some((root) => within(target, root.toLowerCase(), '\\'));
  }
  const caseInsensitive = platform === 'darwin';
  const target = caseInsensitive ? posix.normalize(raw).toLowerCase() : posix.normalize(raw);
  return POSIX_DENIED_ROOTS.some((root) => within(target, caseInsensitive ? root.toLowerCase() : root, '/'));
}

/** 拒绝改写系统目录：写到这些地方基本只会坏事。按当前平台分派。 */
export function isDeniedWriteTarget(abs: string): boolean {
  return isDeniedWriteTargetOn(abs, process.platform);
}

/** 判断 child 是否落在 parent 目录内（用路径比较，大小写在 Windows 上不敏感）。 */
export function isInside(parent: string, child: string): boolean {
  const norm = (v: string) => (process.platform === 'win32' ? v.toLowerCase() : v);
  const p = norm(normalize(parent)).replace(/[\\/]+$/, '');
  const c = norm(normalize(child));
  return c === p || c.startsWith(`${p}${sep}`);
}
