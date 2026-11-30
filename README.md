# 大肥鱼工具箱 · cortico-world-ops

[![npm](https://img.shields.io/npm/v/cortico-world-ops?style=flat-square&color=blue)](https://www.npmjs.com/package/cortico-world-ops)
[![license](https://img.shields.io/npm/l/cortico-world-ops?style=flat-square&color=green)](./LICENSE)

给 [Coopanion](https://github.com/Pal-AI-Lab/Coopanion) 里的桌宠**一套会算账的工具**：读文件、改代码、找东西、看图、看目录、看 git、跑命令——**输出永远封顶，失败给错误码，多件事能塞进一次调用**。

装上它之后，桌宠不用再「读一条 → 问一轮 → 再读一条」，也不用把 3 万字的文件整份吞进上下文。

**平时能拿它干什么**：把一份日志翻完找出报错那几行；一个重构里十几处同名调用一次改完；跑个脚本看它到底报什么错；抓一个文档网页读完了再回答；看一眼截图里写的是什么。


---

## 为什么要它

桌宠的每一次工具调用都是**一轮模型请求**，而每一轮都要把**整段上下文重发一遍**。所以真正贵的不是单次输出多大，而是：

1. **轮次多**——读 6 个文件如果分 6 轮，等于把 6 万 token 的上下文发了 6 遍；
2. **输出不封顶**——一份 8 千行的日志、一个 3 万字符的文件，会永久留在上下文里，之后每一轮都要为它付钱。

这个扩展就是冲着这两件事来的：

- **`ops_batch`** 让你在一轮里读多个文件、改多个文件、跑多条命令——**省一轮，就省一整份上下文**；
- 所有输出都有**字符/行数上限**，被截断时明确写出「还剩多少、怎么续读」，不静默丢内容；
- 失败返回 `[err E_XXX]` + `[next]` 下一步，副作用不确定时标 `[effect unknown]`——**不鼓励模型原样重试**。

---

## 架构与工作流程

```text
Coopanion 桌宠 (大模型推理环境)
  │  调用 ops_* 工具 (单次调用或 ops_batch 批量执行)
  ▼
cortico-world-ops (扩展核心调度层)
  ├─ 安全防护：拒写系统核心目录（Win：%SystemRoot%/Program Files；macOS/Linux：/etc、/System 等）
  ├─ 缓冲与截断：字符与行数硬封顶，超限自动生成摘要并留存句柄
  └─ 失败规范化：输出结构化错误码 [err E_XXX] 与 [next] 续行引导
  ▼
本机系统与运行环境
  ├─ 本地文件系统 (node:fs) ── 读、写、正则查找、深度目录树
  ├─ Git CLI (git.exe)     ── status / diff / log / add / commit
  ├─ Shell 引擎            ── Windows：pwsh 7 / 5.1；macOS·Linux：bash / sh
  └─ 网络抓取 (node:fetch) ── 网页正文提取与接口格式化
```

---

## 安装

### 方式一：扩展市场

Coopanion → 扩展页 → 搜 `cortico-world-ops`（关键词 `ops` / `terminal`）→ 安装 → 重启 → 在 World 列表里启用「大肥鱼工具箱」。

### 方式二：pnpm

在 Coopanion 的 `data/extensions/` 目录下：

```bash
pnpm add cortico-world-ops
```

### 方式三：本地开发

用目录联接 / 软链接把仓库挂进扩展目录，改代码即时生效。下例中的 `<扩展目录>` 指 Coopanion 数据目录下的 `extensions` 文件夹：

```powershell
# Windows (PowerShell)
New-Item -ItemType Junction `
  -Path   '<扩展目录>\local\cortico-world-ops' `
  -Target '<本仓库路径>'
```

```bash
# macOS / Linux
ln -s '<本仓库路径>' '<扩展目录>/local/cortico-world-ops'
```

再在扩展目录的 `package.json` 里加一行并安装：

```json
{ "dependencies": { "cortico-world-ops": "link:./local/cortico-world-ops" } }
```

```powershell
cd '<扩展目录>'
pnpm install
```




## ⚠️ 安全提醒

- 这些工具**以你自己的用户身份**在你机器上执行：**没有沙箱，没有审批弹窗**。`ops_sh` 能跑任何 shell 命令（Windows 上是 PowerShell），包括删文件、改系统设置。
- **只装你信得过的扩展**；不想用了在 World 列表里关掉即可。
- 唯一的内置防线是：`ops_write` / `ops_patch` 拒绝写入系统目录（`E_DENY`）——Windows 拦 `%SystemRoot%`、`Program Files`，macOS / Linux 拦 `/etc`、`/usr/bin`、`/System`、`/Library/Launch*` 这类目录（前缀按分隔符切，`/etcx` 不会误伤）；`ops_git` 的 `status`/`diff`/`log` 均为只读，写操作（`add`/`commit`/`push`）需显式提供明确参数与 message，且拒绝跨仓库目录（`E_OUTSIDE`）。
- 建议在人设/提示词里立规矩，例如「删东西、改系统设置、动别人文件之前先问人」。
- 本扩展**没有遥测、没有后台任务、不往外传任何东西**，工具调用之外不碰你的文件。

## 十一个工具

| 工具 | 干什么 | 关键参数（默认 / 上限） |
|---|---|---|
| `ops_read` | 读文本文件，带行号；同范围未变只回 `unchanged` | `offset`（1 起，负数从末尾）`limit`（100 / 2000）`maxBytes`（8000 / 64000）`fresh` |
| `ops_write` | 写文件，自动建父目录；拒写系统目录；原子落盘 | `content`（必填）`mode=overwrite\|append` `expectedRevision` |
| `ops_patch` | 用一段或**多段**原文精确替换；**不唯一就拒绝**并报出现次数与行号；CRLF 自动适配行尾；多段全量预检后一次落盘 | `old` `new`（空串=删除）`all` `edits[]` `expectedRevision` |
| `ops_find` | `files` 按 glob 列文件或目录 / `content` 按正则搜内容；分页 | `mode` `kind`（`file` / `directory` / `all`）`path` `globs`（`!` 排除）`includeHidden` `ignoreCase` `maxResults`（30 / 500）`cursor` `context`（±行，0-10）`since`（`2h` / `1d` / ISO） |
| `ops_tree` | 按深度看目录结构，自动跳过依赖/缓存目录 | `depth`（2 / 6）`maxEntries`（200 / 1000） |
| `ops_git` | `status` / `diff` / `log` 只读；`add` / `commit` / `push` 写仓库 | `mode` `staged` `maxLines`（80 / 400）`paths` `all` `message` |
| `ops_fetch` | 抓网页或接口：HTML 剥成正文、JSON 自动格式化、按字符封顶 | `url` `maxChars`（3500 / 30000）`raw` `method` `body` `headers` |
| `ops_image` | 读本机图片（jpg/png/gif/bmp/webp）并随回执附上字节；面板配了看图模型时回执带 `[vision]` 文字描述，主脑不支持视觉也能看图 | `path` `paths[]`（张数 / 大小上限在面板「看图」分组调，默认 6 张 / 单张 15 MB / 总量 40 MB） |
| `ops_sh` | 跑 shell 命令或脚本（Windows 默认 PowerShell，macOS/Linux 默认 bash/sh），返回 stdout/stderr/退出码，首行标引擎（`pwsh 7.7` / `bash 5.2`） | `command` `scriptPath` `cwd` `timeoutMs`（60000 / 300000）`filter`（正则只留匹配行）`filterContext` |
| `ops_batch` | **一轮里顺序做多件事**：找 / 读 / 改 / 写 / 命令 | `reads[]`（可 `from` 引用 finds 结果）`patches[]`（透传 `edits[]` / `expectedRevision`）`writes[]` `finds[]` `shells[]`（`$$1` = 字面量 `$1`） |
| `ops_result` | 取回被转存的长回执（按 `offset` 分页） | `ref` `offset` `maxChars`（3000 / 12000） |

### 改代码的标准姿势

```text
ops_tree                      → 摸清项目结构（比 glob 一屏文件便宜得多）
ops_find{mode:"content"}      → 定位到 文件:行号
ops_read{offset,limit}        → 只看要改的那几行，确认原文
ops_batch{patches:[…]}        → 多个文件一次改完
ops_git{mode:"diff"}          → 复查改了什么
```

`ops_patch` 的 `old` 必须**逐字一致且全文件唯一**；被拒（`E_AMBIGUOUS`）就从上面多带两行上下文，确认要全换才加 `all=true`。

`ops_find` 用 `context: 2` 就能直接把命中行前后两行一起看到，省掉「找到行号再读一轮」；`ops_batch` 里 `reads: [{ from: "1" }]` 可以把第 1 个 finds 找到的文件直接读掉，字符串参数还支持 `$1` / `$prev` 传单个路径（要字面量 `$1` 就写 `$$1`）。

### 命令跑在哪个引擎上

`ops_sh` 的引擎由面板「命令引擎」（`sh.shell`）决定，五个挡位：

| 挡位 | 行为 |
|---|---|
| `auto`（默认） | Windows：有 PowerShell 7（`pwsh.exe`）就用它，没有回退系统自带 5.1；macOS / Linux：优先 `bash`，没有回退 `/bin/sh`，**不会主动挑 pwsh** |
| `pwsh` | 强制 PowerShell 7；找不到回 `E_SPAWN` 并提示怎么改 |
| `powershell` | 强制 5.1，只留给「必须在 5.1 下才能加载」的老模块；在 macOS / Linux 上选它直接回 `E_SPAWN` |
| `bash` / `sh` | 强制 POSIX shell；Windows 上需要 `PATH` 里真有（如 Git Bash），没有就回 `E_SPAWN` |

**为什么 Windows 优先 pwsh**：同一份不带 BOM 的 UTF-8 `.ps1`，5.1 会按 GBK 解析——脚本里的中文字面量乱码、`cmd /c echo 中文` 整行丢失、`ConvertFrom-Json` 报 Unterminated、`Set-Content -Encoding UTF8` 还会写出 BOM；pwsh 7 全部正常，`2>&1 | Select-Object` 之后也不会把成功命令判成失败。回执首行的引擎标注就是用来排障的：看到 `ps 5.1` 却出了乱码，就把面板切回 `auto`。

**为什么 macOS / Linux 走 bash**：POSIX 家族只用 `spawn(bin, ['-c', …])`，不带 `-l`，避免 `.bashrc` 的 MOTD / 提示符混进 stdout；命令超长时落临时 `.sh`（`0o700`）执行。`LC_ALL` 与 `LANG` 都没设置时会注入 `C.UTF-8`，极简容器的 POSIX locale 不会把中文输出变成编码错误。

**位置同步（仅 PowerShell）**：两个引擎都不会把 `Set-Location` 同步到 `[Environment]::CurrentDirectory`（实测都是 False），所以前置脚本里手动同步了——`cd` 之后 `[IO.File]::ReadAllLines('相对路径')` 才读得到。写文件仍请走 `ops_write` / `ops_patch`：5.1 下 `Set-Content` 默认写 ANSI，中文会变成 GBK 字节。

**超时**：到点回 `[err E_TIMEOUT]`，并杀掉整棵进程树（不然 `npm` / `node` 子进程会残留）：Windows 用 `taskkill /pid <pid> /t /f`，macOS / Linux 用 `detached: true` 起的独立进程组 + `SIGKILL`。超时之前已经收到的输出会带回来。

### 改文件前先看 revision

`ops_read` 每次都会带一串 `revision=…`；把它填进 `ops_patch` / `ops_write` 的 `expectedRevision`，文件在这期间被别人改过就回 `E_CONFLICT`，一个字节都不写。写入本身是原子的（临时文件 + rename），半路失败原文件不动。

### 多处一起改：`edits[]`

一处一处 patch 要跑好几轮，每轮都得重发一遍上下文。`ops_patch` 的 `edits: [{old, new, all?}, …]` 可以在一次调用里改多处：

```text
ops_patch{path:"D:\\x\\a.ts", edits:[
  {old:"const a = 1;", new:"const a = 42;"},
  {old:"const b = 1;", new:"const b = 43;"}
]}
```

它是**全量预检 + 一次落盘**：任何一段找不到（`E_NOTFOUND`）、不唯一（`E_AMBIGUOUS`）、或两段替换区间重叠（`E_OVERLAP`）都整批拒绝，文件一个字节都不动。回执逐段列出改在哪一行。

### 只找目录、也找隐藏文件

`ops_find` 的 `mode=files` 默认只列文件；要摸目录骨架就用 `kind:"directory"`（只看目录）或 `kind:"all"`（两者都列）。点开头的隐藏文件与目录默认跳过，回执会写「已跳过 N 个点开头的隐藏项」——确实要找就加 `includeHidden:true`（`node_modules` / `.git` 这类依赖缓存目录永远跳过）。

`ops_tree` 里 `🔗 name` 是符号链接或 Windows 目录联接：只标出来、不跟进去，免得绕环路。

### 长回执会自动压成摘要

任何工具回执超过 4000 字，会自动变成「头 1200 字 + 尾 400 字 + `[ref xxx]`」，全文留在扩展内存里。够用就别取；确实要中间那段再用 `ops_result{ref, offset}` 按偏移取。
这样历史里只留摘要，细节按需取——反复读全文是上下文膨胀的主因之一。

### 回执长什么样

```text
[ok read] D:\x\a.md 第 1-150 行 / 共 320 行，revision=4f2a9c1d8b03
1| # 标题
2| …
[next] 还有 170 行没给（本次 limit=150 到头了），接着读用 offset=151
```

```text
[err E_AMBIGUOUS] old 在 D:\x\a.md 里出现 2 次（行 12, 88）
[next] 多带几行上下文让它唯一，或加 all=true 全换
```

### 错误码

| 码 | 含义 |
|---|---|
| `E_INPUT` | 参数不对 |
| `E_READ` / `E_WRITE` | 读不到 / 写不进 |
| `E_DENY` | 拒写系统目录（Win `%SystemRoot%`/`Program Files`，macOS/Linux `/etc`/`/System` 等） |
| `E_NOTFOUND` / `E_AMBIGUOUS` | 原文找不到（附最接近的文件行与首个差异位置）/ 原文不唯一 |
| `E_CONFLICT` | `expectedRevision` 对不上：文件在读过之后变过，这次零写入 |
| `E_OVERLAP` | `edits[]` 里两段的替换区间重叠，整批不改 |
| `E_RANGE` / `E_PATH` | 行号越界 / 路径不存在 |
| `E_REGEX` / `E_CURSOR` | 正则不合法 / 游标解析失败 |
| `E_EXIT` / `E_GIT` | 命令非零退出（附真实退出码与引擎）/ 不是 git 仓库 |
| `E_TIMEOUT` / `E_SPAWN` | 命令超时（已杀进程树，附超时前输出）/ 引擎起不来 |
| `E_FETCH` / `E_TOO_BIG` | 抓不到（网络/代理/超时）/ 响应体超过 8 MB |
| `E_INTERNAL` | 兜底异常（附 `[effect unknown]`） |

## 配置参数速查

扩展页的配置按工具分成四组（读文件与查找 / 命令与抓网页 / 长回执转存 / 看图）；改完**即时生效**，不用重启。

### 读文件与查找

| 面板显示名 | 配置 id | 类型 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 默认读多少行 | `read.lines` | 整数 | 100 | `ops_read` 不指定行数时读这么多 |
| 单次读多少字节 | `read.bytes` | 整数 | 8000 | `ops_read` 单次读取的字节上限 |
| 查找默认条数 | `find.maxResults` | 整数 | 30 | `ops_find` 默认返回多少条命中 |

### 命令与抓网页

| 面板显示名 | 配置 id | 类型 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 命令引擎 | `sh.shell` | 枚举 | `auto` | `auto`＝Windows 优先 pwsh 7 / 回退 5.1，macOS/Linux 优先 bash / 回退 sh；其余为强制指定，找不到报 `E_SPAWN` |
| 命令输出留头 | `sh.head` | 整数 | 60 | `ops_sh` 保留命令输出开头多少行 |
| 命令输出留尾 | `sh.tail` | 整数 | 20 | `ops_sh` 保留命令输出末尾多少行 |
| 抓网页默认字数 | `fetch.chars` | 整数 | 3500 | `ops_fetch` 抓到的正文默认留多少字 |

### 长回执转存

| 面板显示名 | 配置 id | 类型 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 超过多少字转存 | `result.stashAt` | 整数 | 4000 | 回执超过这个字数就压成摘要并留句柄 |
| ops_result 单次取多少字 | `result.page` | 整数 | 3000 | `ops_result` 一次取回多少字 |

### 看图（ops_image）

| 面板显示名 | 配置 id | 类型 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 看图模型 | `image.visionModel` | 字符串 | （空） | OpenAI 兼容接口的模型名；留空＝不启用图生文 |
| 看图接口地址 | `image.visionBaseUrl` | 字符串 | （空） | OpenAI 兼容接口根地址（到 `/v1` 为止）；与看图模型同时填才生效 |
| 看图密钥 | `image.visionKey` | 字符串 | （空） | 看图接口的密钥，Bearer 方式携带；用本地服务（比如 Ollama）就不用填 |
| 单张图片上限 | `image.maxMb` | 整数 | 15 | 单张图最大多少 MB，超了直接拒绝 |
| 一次读图总量上限 | `image.maxTotalMb` | 整数 | 40 | 一次最多带多少 MB 的图，几张加起来超了就拒绝 |
| 一次读几张图 | `image.maxFiles` | 整数 | 6 | `paths` 最多给几个，超了拒绝 |

### 进阶：密钥不落盘（自托管 / 容器）

`image.visionKey` 留空即可，改用进程环境变量 `OPS_VISION_KEY`。CI、容器、或想把密钥交给密钥管理系统的部署走这条；本机自用照面板填就行。

### 环境提示词

注入给模型的一段工具用法说明，写在扩展页「大肥鱼工具箱 · 环境提示词」里，支持 `{{os}}` / `{{shell}}` / `{{home}}` 模板变量，可以直接改；改完即时生效。

## 兼容性

- Extension API：`world@6`（Coopanion 0.2.x / Cortico 同代接口）
- Node 22+
- `ops_sh`：Windows 默认 pwsh 7（回退 5.1），macOS / Linux 默认 bash（回退 `/bin/sh`）；面板「命令引擎」可显式指定，不支持的组合（如非 Windows 上选 `powershell`）会明确回 `E_SPAWN`
- 实测口径：Windows 上长期实跑；macOS / Linux 由 `.github/workflows/test.yml` 在 `ubuntu-latest` / `macos-latest` 上跑整套 `npm test`（Node 22 / 24 / 26），尚未在真机长期跑
- 无运行时依赖，只用 Node 内置模块（`node:fs` / `node:path` / `node:child_process` / `node:crypto`）

## 常见排障

| 现象 | 原因 | 处理 |
|---|---|---|
| 重启后日志没有「大肥鱼工具箱已就绪」 | 扩展没被加载 | 查 junction 是否指对、`package.json` 是否加进 `dependencies`、`pnpm install` 是否跑过 |
| 日志出现「describe.json 与实现不一致」 | 改了 schema 没补实现，或反之 | `npm run check` 看具体哪条 |
| `ops_sh` 中文乱码 | 输出编码不是 UTF-8 | PowerShell 家族已内置 `[Console]::OutputEncoding=UTF8`，POSIX 家族会注入 `LANG` / `LC_ALL=C.UTF-8`；若脚本自己改了编码，在脚本里还原 |
| `ops_fetch` 抓不到网页、其它工具正常 | 宿主没把代理 / 系统证书传给进程 | 确认宿主带了 `NODE_USE_ENV_PROXY=1` / `--use-system-ca`；独立部署或 CI 里跑要自己加 |
| `ops_sh` 报 `E_EXIT` 但没有 stderr | 命令没跑起来（引号/路径/执行策略） | 先跑 `echo ok`（Windows 用 `Write-Output ok`）验证通道；长命令先 `ops_write` 写成 `.ps1` / `.sh` 再用 `scriptPath` |
| `ops_patch` 老是被拒 | 原文不唯一或带了不可见空白 | 用 `ops_read` 复制原文；改不动就整段 `ops_write` |

## 开发与自检

```powershell
npm run check   # describe.json（schema 唯一来源）↔ 实现一致性、schema 形状
npm test        # 上面 + 一组行为断言（临时目录，跑完自清理）
```

设计约定：

- `describe.json` 是 schema 的**唯一来源**，代码里不写第二份声明，启动时比对覆盖率，不一致会点名；
- 工具**永不抛异常**，所有失败都变成结构化回执，不把主循环带崩；
- 宁可在回执里多写一行「截断了、还剩多少」，也不静默丢内容。

## 依赖与参考

| 项目 | 用途 | 许可 |
| --- | --- | --- |
| [dsh-ops](https://github.com/T-Auto/dsh-ops) | 有界输出、结构化失败与分页契约的思路来源 | MIT |
| [cortico-world-devtools](https://www.npmjs.com/package/cortico-world-devtools)（作者 luoluo） | PowerShell 输出编码与「行号 + 内容」的写法约定 | MIT |
| Node.js `fs` / `child_process`、PowerShell `about_Execution_Policies` | 运行时依赖与命令执行策略文档 | — |

## 许可证

[MIT](LICENSE) © HirannU