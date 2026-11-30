# 平台适配审计（cortico-world-ops）

> 基准：`0.3.0`（2026-11-30）。范围：`src/*.ts`、`test/smoke.mjs`、`.github/workflows/`、`package.json`、`describe.json`、`README.md`。
> 口径：逐项写「现状 / 风险 / 处置 / 依据」；能当场改的都改了，改不动的写清为什么。

---

## 一、路径与分隔符

**现状**

- 只有 `src/paths.ts` 做平台判断：`resolvePath()`（`~`、`%VAR%`、本轮新增 `$VAR` / `${VAR}`）、`isDeniedWriteTargetOn()`（分平台目录表）、`isInside()`（Windows 大小写不敏感）。
- `src/ops.ts` 一律走 `node:path` 的 `join` / `relative` / `basename` / `sep`，没有硬编码 `\` 或 `/` 拼接；`walk()` 产出的相对路径用 `relative()`，匹配前统一 `split(sep).join('/')`。
- `globToRegExp()` 自己实现，不依赖 Node 版本：`**/` → `(?:.*/)?`，其余 `**` → `.*`，`*` → `[^/]*`，`?` → `[^/]`，先把路径里的 `\` 归一成 `/`。

**风险**

1. glob 正则固定带 `i` 标志（`src/ops.ts:67`）：在大小写敏感的 Linux 上，`*.MD` 也会命中 `*.md`。**处置：保留**。这是跨平台一致的既有行为，改成平台相关会让同一份提示词在 Windows / Linux 上给出不同结果；写进本审计备查。
2. `**` 的展开规则是项目自定义的，不是 Node 的 `path.matchesGlob` 之类新 API，所以**不随 Node 版本漂移**（Node 22/24/26 行为一致）。依据：`src/ops.ts` 的 `globToRegExp`。

**处置**

- 已改：`resolvePath()` 增加 POSIX `$VAR` / `${VAR}` 展开，且**只在环境里确有值时替换**（未定义原样保留，避免误伤带 `$` 的字面文件名）。
- 已核无问题：`ops_find` / `ops_tree` / `ops_batch` 里没有 `'\\'` 或 `'/'` 硬编码；`sep` 只在需要把平台分隔符转成正斜杠的地方出现。

**依据**：`src/paths.ts`（`resolvePath` / `isDeniedWriteTargetOn` / `isInside`）、`src/ops.ts:43-69`（glob）、`test/smoke.mjs` 的「路径展开认 $VAR」用例。

---

## 二、进程与信号

**现状**

- Windows：`killTree` 用 `spawn('taskkill', ['/pid', pid, '/t', '/f'])`，**先 taskkill 再考虑 `child.kill()`**（顺序反了父进程先死，taskkill 就找不到树）。
- POSIX：`spawn(bin, args, { detached: true })` 让子进程自成进程组，超时用 `process.kill(-pid, 'SIGKILL')`，负 pid 失败再退 `kill(pid)`。
- 超时后会等 `close` 收尾，`KILL_GRACE_MS = 5s` 兜底，保证调用方不被卡死。

**风险**

1. 孙进程能否杀到：Windows 靠 `/t`（实测能杀掉 `node` 孙进程，冒烟里用 `Get-CimInstance` 查 `node.exe` 命令行验证）；POSIX 靠进程组（冒烟里用 `pgrep -f`，pattern 故意拆开拼，避免匹配到检查命令自己）。**两平台都有真实用例**，CI 三平台都跑。
2. `taskkill` 本身不可用（精简 Windows 容器）：`killer.on('error')` → 返回 false → 退到 `child.kill()`，只杀父进程，回执标「进程树清理结果未知」，不谎报。**处置：保留**，并保留这条回执文案。
3. POSIX `detached: true` 的副作用：插件进程自己被 SIGKILL 时，子进程组不会随之退出（session leader 语义）。**处置：不改**——正常结束与超时都会清理；异常退出留下的是用户本来就在跑的命令，杀掉反而更危险。

**处置**：本轮无需改动（逻辑与文案都已是分平台），仅补充了审计结论。

**依据**：`src/shell.ts` 的 `killTree()` / `runShell()`；`test/smoke.mjs` 的「超时杀整棵进程树，node 子进程不残留」与「POSIX 超时杀整个进程组」。

---

## 三、编码

**现状**

- 输出解码：`runShell` 一律按 UTF-8 收 stdout/stderr。
  - Windows PowerShell 家族：prelude 设 `[Console]::OutputEncoding = UTF8`，5.1 的 `#< CLIXML …` 由 `cleanEngineStderr` 拆出真正的 Error/Warning。
  - POSIX：`LC_ALL` / `LANG` 都没设置时注入 `C.UTF-8`。
- 行尾：`headTail()` 先把 `\r\n` 归一成 `\n` 再分行；`ops_read` 的 `lines` 用 `split(/\r?\n/)`，所以 CRLF / LF / 混合文件的行号都成立；`ops_patch` 按文件主导行尾适配（CRLF 文件用 LF 写 `old` 也能命中，替换后仍是 CRLF）。
- `revision()` 对原始文本做哈希：CRLF 与 LF 会得到不同 revision —— 这是 CAS 想要的语义（字节变了就是变了）。

**风险**

1. **UTF-8 BOM**：Windows 编辑器常加 `\uFEFF`，它不可见，会让 `ops_read` 的第 1 行看起来多一个怪字符，模型也容易把它抄进 `ops_patch` 的 `old`。**处置：已改（展示层）**——`ops_read` 剥掉首行的 BOM 再回显，并在首行注明「（含 UTF-8 BOM，第一行开头的 \uFEFF 就是它）」；`revision` 仍按原始字节算，带 BOM 与不带 BOM 是两个不同 revision（CAS 语义不变）；`ops_patch` 用回显出来的文本（无 BOM）照样能命中，BOM 留在原处。注：`indexOf` 本身不受 BOM 影响（BOM 在索引 0，内容从 1 开始），所以匹配层不需要特判——真正会出问题的是「模型抄了 BOM 之后的诊断噪音」。
2. 本地 codepage：POSIX 侧只兜底 `LANG/LC_ALL`，如果用户显式设了 `LC_ALL=POSIX`，中文输出仍可能出错。**处置：不改**（尊重用户显式配置），排障表已提示。

**处置**：本轮新增 BOM 提示 + 冒烟用例「read 提示 UTF-8 BOM」。

**依据**：`src/text.ts`（`headTail` / `revision`）、`src/ops.ts`（`read` / `planReplace`）、`src/shell.ts`（`PRELUDE` / `cleanEngineStderr` / `shellEnv`）。

---

## 四、临时文件与原子写

**现状**

- `atomic.ts`：临时文件写在**目标同目录**（`${abs}.ops-tmp-<pid>-<ts>`），`rename` 是同分区操作 → 不会 `EXDEV`；失败时 `unlink` 清理，原文件不动。
- `shell.ts`：PowerShell 的临时 `.ps1`（带 BOM）与 POSIX 的临时 `.sh` 落在 `os.tmpdir()`，`finish()` 里删除；POSIX 临时脚本用 `mode: 0o700` 创建。

**风险**

1. **权限位**：`rename` 覆盖会让新文件继承临时文件的权限，`.sh` 的 `+x` 会被抹掉。**处置：已改**——POSIX 上覆盖已有文件时先 `statSync(abs).mode & 0o777`，写完后 `chmodSync(tmp, mode)` 再 rename（不能只靠 `open(..., mode)`，那会被 umask 削）。Windows 跳过（无执行位概念）。
2. **掉电/崩溃**：只 `write` 不 `fsync` 时，可能留下「长度对、内容全零」的空壳。**处置：已改**——写完 `fsyncSync(fd)` 再 rename。
3. **临时文件残留**：插件进程被 SIGKILL 时 `.ops-tmp-*` 会留在目标目录（`os.tmpdir()` 的 `.ps1` / `.sh` 同理）。**处置：保留**——清理靠下次写入时同名前缀覆盖或用户手工删；不做启动扫描（会误删别的进程正在写的文件）。
4. **测试里的 EPERM**：冒烟测试的临时目录清理是 `rmSync(..., maxRetries: 20)`，失败只打印警告、不影响断言。属测试侧噪音，与插件运行时无关。

**处置**：本轮改 `atomic.ts`（fsync + 权限保留）+ 冒烟用例「atomic 写盘保留可执行位 0o755」（POSIX 才跑，Windows 显式跳过并说明）。

**依据**：`src/atomic.ts`、`src/shell.ts`（`preparePowerShell` / `preparePosix`）。

---

## 五、权限与安全

**现状**

- 写保护：`paths.ts` 分平台表 —— Windows 拦 `%SystemRoot%` / `Program Files` / `Program Files (x86)` / `c:\windows`；POSIX 拦 `/`（仅根目录本身）、`/etc`、`/private/etc`、`/bin`、`/sbin`、`/lib*`、`/boot`、`/dev`、`/proc`、`/sys`、`/usr/{bin,sbin,lib,lib64,libexec}`、`/System`、`/System/Library`、`/Library/Launch*`。边界按分隔符切：`/etc` 挡 `/etc/passwd`，`/etcx` 放行。macOS 比较时转小写（`/ETC/passwd` 也挡）。
- `home` 展开：`~` → `os.homedir()`；Windows 另外认 `%VAR%`；本轮补 POSIX `$VAR`。
- `git.ts`：调用 `git`（不硬编码 `git.exe`），Windows 才传 `windowsHide`。
- `net.ts`：用 Node 原生 `fetch`；不读 Windows 注册表代理。
- `image.ts`：只读文件 + 可选 vision 调用，无平台分支。

**风险**

1. **代理**：Node 原生 `fetch`（undici）默认**不读** `HTTP(S)_PROXY`，需要 `NODE_USE_ENV_PROXY=1`（Node 24+）或启动参数 `--use-env-proxy`。Coopanion 的启动参数里已有 `--use-env-proxy`，但独立部署时要自己开。**处置：不改代码**，写进本审计与 README 排障。
2. **HTTPS 证书**：默认用 Node 自带 CA 包；用系统钥匙串/证书库需 `--use-system-ca`（Coopanion 也传了）。企业内网自签证书抓取失败时先查这两个开关。
3. **git 没装**：之前 `ENOENT` 会被当成「不在仓库里」，误导。**处置：已改**——单独识别 `ENOENT`，回「找不到 git 可执行文件」并给按平台的安装提示。
4. 其它 Windows-only 判断：`src/*.ts` 里除 `paths.ts` / `shell.ts` / `git.ts` 的 `windowsHide` 外，没有别处依赖 `process.platform === 'win32'`；`ops_batch` / `ops_find` / `ops_read` 完全平台无关。

**处置**：本轮改 `git.ts`（git 未安装的可读错误）、`paths.ts`（`$VAR`）。

**依据**：`src/paths.ts`、`src/git.ts`、`src/net.ts`；冒烟里的「系统目录表 / POSIX 边界 / macOS 边界 / Windows 边界」四条。

---

## 六、UI/文案与元数据

**现状**

- `describe.json`：`ops_sh` 已是「Windows 默认 PowerShell，macOS/Linux 默认 bash/sh」，`command` / `scriptPath` 也写了 `.ps1` / `.sh`；其余 10 个工具描述平台无关。
- `config.ts`：`sh.shell` 五挡位、描述按平台分写；本轮把注释「auto 优先 pwsh」与分组描述「用哪个 PowerShell 引擎」改成平台无关口径。
- `ENV_PROMPT.md`：注入 `{{ops.os}}` / `{{ops.shell}}` / `{{ops.home}}`，没有写死 PowerShell 语法的句子。
- `package.json`：`os` 已删（全平台）；`engines.node = ">=22"`；`files` 只含 `src` / `describe.json` / `README.md` / `CHANGELOG.md` / `icon.svg` / `LICENSE`（`notes/` 与 `.github/` 不进包）。
- **行尾**：仓库此前混着 CRLF（`src/git.ts`、`src/index.ts` 等），`.gitattributes` 缺失导致检出行为随编辑器漂移。**处置：已改**——新增 `.gitattributes`（`* text=auto eol=lf`），并把工作区一次归一到 LF。

**风险**：`README.md` 的口径与代码同步靠人工；`CHANGELOG` 已注明「多平台验证通过前不收口 0.3.0」。

**处置**：本轮改 `config.ts` 注释/分组描述、新增 `.gitattributes`、归一 LF。

**依据**：`describe.json`、`src/config.ts`、`src/ENV_PROMPT.md`、`package.json`、`.gitattributes`。

---

## 七、CI

**现状**：`.github/workflows/test.yml`，`ubuntu-latest` / `macos-latest` / `windows-latest`。

**风险**：只有 `npm test`（内部已含 `scripts/check.mjs`），自检失败时与行为断言失败混在一起；Node 版本矩阵没覆盖本机实际用的 26。

**处置**：已改——拆出独立 `npm run check` 步骤，矩阵扩到 `node: [22, 24, 26]`（`engines` 仍写 `>=22`，不写死 26）。仍未覆盖：真机长期跑（等羽羽推 GitHub 后才有第一次真实结果）。

**依据**：`.github/workflows/test.yml`。

---

## 附：0.3.0 期间平台相关改动清单

| 文件 | 改动 |
|---|---|
| `src/paths.ts` | `resolvePath` 支持 POSIX `$VAR` / `${VAR}` |
| `src/atomic.ts` | `fsync` + POSIX 覆盖写保留权限位；注释说明为何临时文件放同目录 |
| `src/git.ts` | git 未安装时回可读错误；`windowsHide` 仅在 Windows 传 |
| `src/ops.ts` | `ops_read` 展示层去掉 BOM 并说明（revision 仍按原始字节） |
| `src/config.ts` | 注释与分组描述去掉「PowerShell 专用」口径 |
| `.gitattributes` | 新增：`* text=auto eol=lf` |
| `src/index.ts` 等 7 个文件 | 工作区行尾归一为 LF（内容未变） |
| `.github/workflows/test.yml` | 独立 `npm run check` 步骤；Node 22/24/26 |
| `test/smoke.mjs` | 新增 `$VAR` 展开、BOM 提示、atomic 权限保留三条用例 |
