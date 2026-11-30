/**
 * Shell 引擎层：探测、选择、执行。Windows 走 PowerShell 家族，macOS / Linux 走 POSIX shell。
 *
 * 写法由这些实测事实决定：
 *
 * 1. **Windows 5.1 读不带 BOM 的 UTF-8 会按 GBK 解析**：脚本里的中文字面量乱码、`cmd /c echo 中文`
 *    整行丢失、`ConvertFrom-Json` 报 Unterminated。pwsh 7 正常，所以 Windows 上 `auto` 优先 pwsh，
 *    `powershell` 只当逃生口；需要落临时 .ps1 时必须写**带 BOM 的 UTF-8**，否则 5.1 下中文必乱。
 * 2. **PowerShell 不会同步 `[Environment]::CurrentDirectory`**：prelude 里手动同步，
 *    否则 `cd` 之后 `[IO.File]::ReadAllLines('相对路径')` 读不到文件。
 * 3. **Windows 上只 kill 父进程会留下 node/npm 孤儿**：用 `taskkill /pid <pid> /t /f` 杀整棵树。
 * 4. **POSIX 只 kill 父进程同样留孤儿**：spawn 时 `detached: true` 让子进程自成进程组，
 *    超时用 `process.kill(-pid, 'SIGKILL')` 杀整组。
 * 5. **`-ExecutionPolicy` 是 Windows 专属参数**：非 Windows 的 pwsh 传了会直接报错。
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename as pathBasename, join } from 'node:path';

export type ShellMode = 'auto' | 'pwsh' | 'powershell' | 'bash' | 'sh';
export type EngineId = 'pwsh' | 'powershell' | 'bash' | 'sh';
export type EngineFamily = 'powershell' | 'posix';

export interface EngineInfo {
  id: EngineId;
  family: EngineFamily;
  /** 回执首行用的短标签，如 `pwsh 7.7` / `ps 5.1` / `bash 5.2` / `sh`。 */
  label: string;
  /** 完整版本号；sh 这类拿不到版本的给空串。 */
  version: string;
}

interface Probe extends EngineInfo {
  available: boolean;
  reason?: string;
}

const ALL_ENGINES: readonly EngineId[] = ['pwsh', 'powershell', 'bash', 'sh'];

/** 探测超时：pwsh 在 WindowsApps 下是 Store 别名，卡住时不能拖死首调。 */
const PROBE_TIMEOUT_MS = 8_000;
/** 探测结果缓存多久；插件热重载会调 resetShellProbe() 立刻作废。 */
const PROBE_TTL_MS = 60_000;
/** stdout / stderr 各自最多留这么多字节。 */
const OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
/** -EncodedCommand 的脚本长度上限（base64 后还要塞进 32k 的命令行）。 */
const ENCODED_MAX_CHARS = 24_000;
/** POSIX 上超过这个长度就不塞 `-c`，改写临时 .sh 执行（ARG_MAX 各平台 256KB～2MB，留足余量）。 */
const POSIX_INLINE_MAX = 100_000;
/** 超时后等进程收尾的时间；到点就算没关干净也先回执。 */
const KILL_GRACE_MS = 5_000;

const probeCache = new Map<EngineId, { at: number; probe: Probe }>();

/** 清掉探测缓存：插件热重载、装完引擎、改 PATH 之后重新探。 */
export function resetShellProbe(): void {
  probeCache.clear();
}

function shortVersion(version: string): string {
  const parts = version.replace(/[^\d.].*$/, '').split('.').filter(Boolean);
  return parts.slice(0, 2).join('.') || version;
}

function isWindows(platform: string = process.platform): boolean {
  return platform === 'win32';
}

/** PowerShell 的公共参数：`-ExecutionPolicy` 只在 Windows 上传（非 Windows 的 pwsh 不认它）。 */
function psArgs(platform: string = process.platform): string[] {
  return isWindows(platform)
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']
    : ['-NoProfile', '-NonInteractive'];
}

function labelOf(id: EngineId, version: string): string {
  if (id === 'pwsh') return version ? `pwsh ${shortVersion(version)}` : 'pwsh';
  if (id === 'powershell') return version ? `ps ${shortVersion(version)}` : 'ps';
  if (id === 'bash') return version ? `bash ${shortVersion(version)}` : 'bash';
  return 'sh';
}

function familyOf(id: EngineId): EngineFamily {
  return id === 'pwsh' || id === 'powershell' ? 'powershell' : 'posix';
}

function probe(id: EngineId): Probe {
  const unavailable = (reason: string): Probe => ({
    id,
    family: familyOf(id),
    label: labelOf(id, ''),
    version: '',
    available: false,
    reason,
  });

  const [bin, args] = id === 'pwsh' || id === 'powershell'
    ? [id, [...psArgs(), '-Command', '$PSVersionTable.PSVersion.ToString()']]
    : id === 'bash'
      ? ['bash', ['-c', 'printf %s "$BASH_VERSION"']]
      : ['sh', ['-c', 'printf ok; printf %s "${KSH_VERSION:-}"']];

  let result;
  try {
    result = spawnSync(bin, args as string[], {
      timeout: PROBE_TIMEOUT_MS,
      ...(isWindows() ? { windowsHide: true } : {}),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    return unavailable(`探测抛错：${String((e as Error)?.message ?? e)}`);
  }
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return unavailable(code === 'ENOENT' ? 'PATH 里没有它' : `探测失败：${String(result.error.message ?? result.error)}`);
  }
  if (result.status !== 0) {
    const why = String(result.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? '';
    return unavailable(`探测退出码 ${result.status ?? '?'}${why ? `：${why.slice(0, 120)}` : ''}`);
  }
  const out = String(result.stdout ?? '').trim();
  if (id === 'sh') {
    // sh 没有统一的版本变量：只要真能跑出输出就算可用（WSL 的 bash.exe 桩会非零退出，已在上面挡掉）。
    if (!out.startsWith('ok')) return unavailable('探测没跑起来');
    const version = out.slice(2).trim();
    return { id, family: 'posix', label: labelOf(id, version), version, available: true };
  }
  if (!out) return unavailable('探测没拿到版本号');
  const version = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? '';
  return { id, family: familyOf(id), label: labelOf(id, version), version, available: true };
}

/**
 * 只探当前挡位真会用到的那几个引擎。
 *
 * Windows 上的 `bash` / `sh` 可能是 WSL 的桩程序，探一次要几秒——`auto` 别为它们付这个代价，
 * 只有用户显式选了 bash / sh 才去探。
 */
function enginesNeeded(mode: ShellMode, platform: string): EngineId[] {
  const windows = isWindows(platform);
  if (mode === 'auto') return windows ? ['pwsh', 'powershell'] : ['bash', 'sh'];
  if (mode === 'powershell') return windows ? ['powershell'] : [];
  return [mode];
}

function probeOf(id: EngineId): Probe {
  const hit = probeCache.get(id);
  if (hit && Date.now() - hit.at < PROBE_TTL_MS) return hit.probe;
  const fresh = probe(id);
  probeCache.set(id, { at: Date.now(), probe: fresh });
  return fresh;
}

/** 未探测的引擎一律算不可用——它们本来也不会被当前挡位选中。 */
function availability(found: Partial<Record<EngineId, Probe>>): Record<EngineId, boolean> {
  const map = { pwsh: false, powershell: false, bash: false, sh: false } as Record<EngineId, boolean>;
  for (const id of ALL_ENGINES) map[id] = found[id]?.available === true;
  return map;
}

/** 挑引擎的结果：成功给 id，失败分「这平台根本没有」与「还没装」两种。 */
export type EngineChoice =
  | { ok: true; id: EngineId }
  | { ok: false; reason: 'unsupported-platform'; id: EngineId }
  | { ok: false; reason: 'missing'; ids: EngineId[] };

/**
 * 纯策略：按平台与各引擎可用性决定用哪个——不碰进程，方便单测覆盖三平台。
 *
 * - `win32`：`auto` 优先 pwsh，其次 powershell；`bash` / `sh` 只有显式选且真的装了才用。
 * - `darwin` / `linux`：`auto` 优先 bash，其次 sh，**不主动选 pwsh**（显式指定才用）；
 *   `powershell`（Windows PowerShell 5.1）在这两个平台上一律判为不可用。
 */
export function pickEngine(
  mode: ShellMode,
  platform: string,
  available: Record<EngineId, boolean>,
): EngineChoice {
  const windows = isWindows(platform);
  if (mode === 'powershell') {
    if (!windows) return { ok: false, reason: 'unsupported-platform', id: 'powershell' };
    return available.powershell
      ? { ok: true, id: 'powershell' }
      : { ok: false, reason: 'missing', ids: ['powershell'] };
  }
  if (mode === 'pwsh') {
    return available.pwsh ? { ok: true, id: 'pwsh' } : { ok: false, reason: 'missing', ids: ['pwsh'] };
  }
  if (mode === 'bash') {
    return available.bash ? { ok: true, id: 'bash' } : { ok: false, reason: 'missing', ids: ['bash'] };
  }
  if (mode === 'sh') {
    return available.sh ? { ok: true, id: 'sh' } : { ok: false, reason: 'missing', ids: ['sh'] };
  }
  // auto
  if (windows) {
    if (available.pwsh) return { ok: true, id: 'pwsh' };
    if (available.powershell) return { ok: true, id: 'powershell' };
    return { ok: false, reason: 'missing', ids: ['pwsh', 'powershell'] };
  }
  if (available.bash) return { ok: true, id: 'bash' };
  if (available.sh) return { ok: true, id: 'sh' };
  return { ok: false, reason: 'missing', ids: ['bash', 'sh'] };
}

/** 按面板挡位挑引擎；挑不到时返回现成的 `[err E_SPAWN]` 回执。 */
export function resolveEngine(mode: ShellMode): { engine: EngineInfo } | { error: string } {
  const platform = process.platform;
  const needed = enginesNeeded(mode, platform);
  const found: Partial<Record<EngineId, Probe>> = {};
  for (const id of needed) found[id] = probeOf(id);
  const choice = pickEngine(mode, platform, availability(found));
  if (choice.ok) {
    const hit = found[choice.id] ?? probeOf(choice.id);
    return { engine: { id: hit.id, family: hit.family, label: hit.label, version: hit.version } };
  }
  if (choice.reason === 'unsupported-platform') {
    return {
      error: `[err E_SPAWN] sh.shell=powershell，但 Windows PowerShell 5.1 只在 Windows 上有（当前平台 ${platform}）`
        + '\n[next] 把面板「命令引擎」切成 auto / bash / sh',
    };
  }
  const reasons = choice.ids.map((id) => `${id}：${found[id]?.reason ?? '原因未知'}`).join('；');
  const hint = mode === 'auto'
    ? (isWindows(platform) ? '装 PowerShell 7，或确认 powershell.exe 在 PATH 里' : '确认 bash 或 /bin/sh 可用')
    : `装好 ${choice.ids[0]}，或把面板「命令引擎」切成 auto`;
  return { error: `[err E_SPAWN] 起不了命令引擎（${reasons}）\n[next] ${hint}` };
}

/**
 * POSIX 下补 UTF-8 locale：`LC_ALL` 与 `LANG` 都没设时才注入。
 * 极简容器默认 POSIX locale，中文输出会直接抛编码错误。
 */
export function shellEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (base.LC_ALL || base.LANG) return base;
  return { ...base, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' };
}

/**
 * 公共前置（仅 PowerShell）：UTF-8 进出 + 位置同步。
 *
 * 不设 `$PSDefaultParameterValues['*:Encoding']`：5.1 下会让 Set-Content 写出 BOM，
 * 还会让不认这个参数的 cmdlet 报错。写文件请走 ops_write / ops_patch。
 */
const PRELUDE = [
  '$ErrorActionPreference = "Continue"',
  // 5.1 在 stderr 被重定向时会把进度记录也序列化出来（CLIXML），尽是噪音。
  '$ProgressPreference = "SilentlyContinue"',
  '$__opsUtf8 = [System.Text.UTF8Encoding]::new($false)',
  'try { [Console]::InputEncoding = $__opsUtf8 } catch { }',
  '[Console]::OutputEncoding = $__opsUtf8',
  '$OutputEncoding = $__opsUtf8',
  "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Select-String:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Import-Csv:Encoding'] = 'utf8'",
  // 位置同步：交给内置 cmdlet 干活，回来再同步 .NET 的工作目录。
  'function global:Set-Location { $__opsR = Microsoft.PowerShell.Management\\Set-Location @args; try { [Environment]::CurrentDirectory = (Get-Location -PSProvider FileSystem).ProviderPath } catch { }; $__opsR }',
  'function global:Push-Location { $__opsR = Microsoft.PowerShell.Management\\Push-Location @args; try { [Environment]::CurrentDirectory = (Get-Location -PSProvider FileSystem).ProviderPath } catch { }; $__opsR }',
  'function global:Pop-Location { $__opsR = Microsoft.PowerShell.Management\\Pop-Location @args; try { [Environment]::CurrentDirectory = (Get-Location -PSProvider FileSystem).ProviderPath } catch { }; $__opsR }',
].join('\n');

/**
 * 把 PowerShell 脚本包起来：成功/失败都落成明确的退出码。
 *
 * 关键在 `$?` 与 `$LASTEXITCODE` 的取用顺序——先各自存下来再判断，
 * 否则 `if` 的条件求值会自己把 `$?` 刷成 True。
 */
export function buildPowerShellScript(body: string): string {
  return [
    PRELUDE,
    '',
    'try {',
    '$__opsExit = 0',
    body,
    '$__opsOk = $?',
    '$__opsLec = $LASTEXITCODE',
    'if ($null -ne $__opsLec) { $__opsExit = [int]$__opsLec } elseif (-not $__opsOk) { $__opsExit = 1 }',
    '} catch {',
    '  try { [Console]::Error.WriteLine(("{0}" -f $_.Exception.Message)) } catch { }',
    '  $__opsExit = 1',
    '}',
    'exit $__opsExit',
  ].join('\n');
}

/**
 * 5.1 在 stderr 被重定向时会把错误/进度序列化成 `#< CLIXML …` 一大坨。
 * 这里只把真正的错误/警告条目捞出来，别让 CLIXML 噪音盖掉可读信息。
 */
export function cleanEngineStderr(text: string): string {
  if (!text.includes('#< CLIXML')) return text;
  const decoded = (raw: string): string => raw
    .replace(/_x000D__x000A_/g, '\n')
    .replace(/_x000A_/g, '\n')
    .replace(/_x000D_/g, '\r')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
  const kept: string[] = [];
  const re = /<S S="(Error|Warning)">([\s\S]*?)<\/S>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const piece = decoded(m[2]).replace(/\r?\n$/, '').trim();
    if (piece) kept.push(piece);
  }
  // 只有进度/提示时整段丢掉；别把半截 XML 留在回执里。
  return kept.length ? kept.join('\n') : '';
}

export interface ShellRunOptions {
  engine: EngineInfo;
  /** 命令正文；与 scriptPath 二选一（scriptPath 优先）。 */
  body?: string;
  /** 脚本路径：PowerShell 走 `& 'path'`，POSIX 直接 `bin path`。 */
  scriptPath?: string;
  cwd?: string;
  timeoutMs: number;
}

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  elapsedMs: number;
  killedTree: boolean;
  truncated: boolean;
  /** 进程压根没起来（如 ENOENT）。 */
  spawnError?: string;
}

interface Prepared {
  args: string[];
  tempFile: string | null;
}

/** 脚本太长就别塞命令行，落成带 BOM 的临时 .ps1（5.1 下没 BOM 中文必乱）。 */
function preparePowerShell(body: string, scriptPath?: string): Prepared {
  const source = scriptPath ? `& '${scriptPath.replace(/'/g, "''")}'` : body;
  const script = buildPowerShellScript(source);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  if (encoded.length <= ENCODED_MAX_CHARS) return { args: [...psArgs(), '-EncodedCommand', encoded], tempFile: null };
  const tempFile = join(tmpdir(), `ops-sh-${process.pid}-${randomBytes(4).toString('hex')}.ps1`);
  writeFileSync(tempFile, `\uFEFF${script}`, 'utf8');
  return { args: [...psArgs(), '-File', tempFile], tempFile };
}

/** POSIX：短命令 `-c`，长命令落临时 .sh；脚本文件直接执行。 */
function preparePosix(body: string, scriptPath?: string): Prepared {
  if (scriptPath) return { args: [scriptPath], tempFile: null };
  if (body.length <= POSIX_INLINE_MAX) return { args: ['-c', body], tempFile: null };
  const tempFile = join(tmpdir(), `ops-sh-${process.pid}-${randomBytes(4).toString('hex')}.sh`);
  writeFileSync(tempFile, body, { encoding: 'utf8', mode: 0o700 });
  return { args: [tempFile], tempFile };
}

/**
 * 杀整棵进程树。两平台都必须「整棵」，只杀父进程会留下 node/npm 孤儿占着管道。
 *
 * - Windows：`taskkill /pid <pid> /t /f`，且必须先 taskkill 再考虑 child.kill()——
 *   先把父进程打死，taskkill 就找不到这棵树了。
 * - POSIX：spawn 时 `detached: true`，子进程自成进程组，负 pid 才是整组的入口。
 */
function killTree(pid: number | undefined, platform: string = process.platform): Promise<boolean> {
  if (!pid) return Promise.resolve(false);
  if (!isWindows(platform)) {
    try {
      process.kill(-pid, 'SIGKILL');
      return Promise.resolve(true);
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
        return Promise.resolve(true);
      } catch {
        return Promise.resolve(false);
      }
    }
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => done(false));
      killer.on('close', (code) => done(code === 0));
    } catch {
      done(false);
    }
  });
}

function emptyResult(overrides: Partial<ShellRunResult>): ShellRunResult {
  return {
    stdout: '',
    stderr: '',
    code: null,
    signal: null,
    timedOut: false,
    elapsedMs: 0,
    killedTree: false,
    truncated: false,
    ...overrides,
  };
}

/** 跑一次脚本，把三种真实失败态分开报：超时、起不来、非零退出。 */
export async function runShell(opts: ShellRunOptions): Promise<ShellRunResult> {
  const { engine, body = '', scriptPath, cwd, timeoutMs } = opts;
  const windows = isWindows();
  let prepared: Prepared;
  try {
    prepared = engine.family === 'powershell' ? preparePowerShell(body, scriptPath) : preparePosix(body, scriptPath);
  } catch (e) {
    return emptyResult({ spawnError: `临时脚本落盘失败：${String((e as Error)?.message ?? e)}` });
  }

  const started = Date.now();
  return new Promise<ShellRunResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let killedTree = false;
    let spawnFailure: string | undefined;
    let truncated = false;
    let outBytes = 0;
    let errBytes = 0;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let child;
    try {
      child = spawn(engine.id, prepared.args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 补 UTF-8 locale；Windows 的 PowerShell 自己管编码，不用碰环境变量。
        ...(engine.family === 'posix' ? { env: shellEnv() } : {}),
        // POSIX 下 detached 才让子进程自成进程组，超时能一组杀干净。
        ...(windows ? { windowsHide: true } : { detached: true }),
      });
    } catch (e) {
      if (prepared.tempFile) {
        try { unlinkSync(prepared.tempFile); } catch { /* 清理失败不影响结果 */ }
      }
      resolve(emptyResult({
        elapsedMs: Date.now() - started,
        spawnError: String((e as Error)?.message ?? e),
      }));
      return;
    }

    const cleanup = (): void => {
      if (prepared.tempFile) {
        try { unlinkSync(prepared.tempFile); } catch { /* 临时文件被占用就算了 */ }
      }
    };

    const finish = (code: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      cleanup();
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        code,
        signal,
        timedOut,
        elapsedMs: Date.now() - started,
        killedTree,
        truncated,
        spawnError: spawnFailure,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes >= OUTPUT_LIMIT_BYTES) { truncated = true; return; }
      outChunks.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= OUTPUT_LIMIT_BYTES) { truncated = true; return; }
      errChunks.push(chunk);
      errBytes += chunk.length;
    });

    const graceTimer = setTimeout(() => {
      // 进程树没杀干净也不能卡住调用方：先回执，输出按已收到的算。
      finish(null, 'SIGKILL');
    }, timeoutMs + KILL_GRACE_MS);

    const timer = setTimeout(() => {
      timedOut = true;
      // 只走整树清理：抢先去 kill 父进程会让整棵树失联，剩下的子进程就一直挂着。
      void killTree(child.pid, process.platform).then((ok) => {
        killedTree = ok;
        if (!ok) {
          try { child.kill(); } catch { /* 已经退了 */ }
        }
      });
      // 真正的收尾交给 'close'；上面那条 grace 计时器兜底。
    }, timeoutMs);

    child.on('error', (e) => {
      spawnFailure = `启动 ${engine.id} 失败：${String(e?.message ?? e)}`;
      finish(null, null);
    });

    child.on('close', (code, signal) => finish(code, signal));
  });
}

/** 纯工具：从脚本路径判断它是不是 PowerShell 脚本（给错引擎时用得上）。 */
export function looksPowerShellScript(scriptPath: string): boolean {
  return /\.ps1$/i.test(pathBasename(String(scriptPath ?? '').trim()));
}
