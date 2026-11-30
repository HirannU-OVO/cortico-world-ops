/** 大肥鱼工具箱 World 的定义：id / 默认配置 / 工具 / 面板配置 / 环境提示词。 */
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';


import type { WorldDefinition } from 'cortico/world.ts';

import { cloneDefaults, missingDefaults, opsConfigGroups, resolveLimits, type OpsConfig } from './config.ts';
import { Ops, clearReadMemo } from './ops.ts';
import { seedConfigFile } from './seed.ts';
import { resetShellProbe, type ShellMode } from './shell.ts';
import { assertCoverage, buildTools, handlers, loadDescribe } from './tools.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';

export type { OpsConfig } from './config.ts';

const DESCRIBE = loadDescribe();

/** 平台名，只用于提示词里的「当前环境」。 */
function osLabel(platform: string): string {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

/** 挡位 → 稳定标签；不探测进程，避免把 spawnSync 放进每轮的前缀装配。 */
function shellLabelOf(mode: ShellMode, platform: string): string {
  const win = platform === 'win32';
  switch (mode) {
    case 'pwsh':
      return 'pwsh 7';
    case 'powershell':
      return win ? 'Windows PowerShell 5.1' : 'Windows PowerShell 5.1（本平台不可用）';
    case 'bash':
      return 'bash';
    case 'sh':
      return '/bin/sh';
    default:
      return win ? 'PowerShell（auto）' : 'bash（auto）';
  }
}

/** 环境提示词模板：注入 os / shell / home 静态环境变量。 */
const ENV_PROMPT_PATH = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export class OpsWorld implements World {
  readonly id = 'ops';
  private host: WorldHost | null = null;
  private readonly cfg: OpsConfig;
  private readonly ops: Ops;
  private readonly cache: ToolDef[];
  /** 补默认值的结果，留给 start() 记日志。 */
  private seedNote = '';

  constructor(opts: { cfg: OpsConfig; botDir?: string; persist?: (patch: unknown) => void }) {
    this.cfg = opts.cfg;
    this.ops = new Ops(() => resolveLimits(this.cfg));
    this.cache = buildTools(this.ops, DESCRIBE.tools, this.cfg);

    // 段已存在但缺项时自己补齐：内存立刻生效，文件也写回（内核只在整段缺失时种默认值）。
    const patch = missingDefaults(this.cfg);
    if (Object.keys(patch).length) {
      try {
        opts.persist?.(patch);
      } catch {
        /* 内核的 persist 在某些路径上只改内存，失败不影响内存对象本身 */
      }
      if (opts.botDir) {
        const seeded = seedConfigFile(opts.botDir, { worlds: { ops: patch } });
        this.seedNote = seeded.ok
          ? `补齐默认项：${seeded.added.join(', ') || '无'}`
          : `补齐默认项失败（${seeded.error ?? '未知原因'}），面板可能显示空值`;
      }
    }
  }

  /**
   * 注入会话内稳定的环境信息（os / shell / home），避免打穿 Prompt Cache。
   *
   * 这里刻意**不探测引擎**：`envPromptVars()` 走在前缀装配路径上（每轮都可能被调），
   * 而 `resolveEngine()` 会 spawnSync 起进程——pwsh 在 WindowsApps 下是 Store 别名，最坏能卡到 8s；
   * 探测结果一旦抖动还会让前缀变来变去，正好打穿它想保护的 Prompt Cache。
   * 所以只按平台和面板挡位给一个稳定标签，真实引擎以 `ops_sh` 回执首行为准。
   */
  envPromptVars(): Record<string, string> {
    return {
      'ops.os': osLabel(process.platform),
      'ops.shell': shellLabelOf(resolveLimits(this.cfg).shShell, process.platform),
      'ops.home': homedir(),
    };
  }

  tools(): ToolDef[] {
    return this.cache;
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      config: opsConfigGroups(),
      promptDocs: [
        {
          key: 'worlds.ops.envPrompt',
          title: '大肥鱼工具箱 · 环境提示词',
          description: '告诉 bot 什么时候用 ops_tree / ops_find / ops_patch / ops_batch，以及 [err E_XXX] 与 [effect unknown] 该怎么读。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          // 占位符要在这里声明：面板据此把 {{…}} 标成已知变量并显示当前值，
          // 没声明的会被当成未知占位符（羽羽看到「看上去没写对」就是这个）。
          vars: [
            { name: 'ops.os', description: '当前平台名：Windows / macOS / Linux' },
            { name: 'ops.shell', description: 'ops_sh 默认引擎的展示名；实际引擎看回执首行' },
            { name: 'ops.home', description: '当前用户主目录的绝对路径' },
          ],
        },
      ],
    } as WorldWebUiDecl;
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    clearReadMemo();
    // 插件热重载 / 刚装完 pwsh 都要重新探引擎，别拿上一次的缓存。
    resetShellProbe();
    const problems = assertCoverage(DESCRIBE.tools, handlers(this.ops));
    if (problems.length) {
      this.host?.log?.warn?.(`大肥鱼工具箱：describe.json 与实现不一致 —— ${problems.join('；')}`);
    }
    if (this.seedNote) this.host?.log?.info?.(`大肥鱼工具箱：${this.seedNote}`);
    const limits = resolveLimits(this.cfg);
    this.host?.log?.info?.(
      `大肥鱼工具箱已就绪：${DESCRIBE.tools.length} 个工具；读 ${limits.readLines} 行 / 查 ${limits.findResults} 条`
        + ` / 命令 ${limits.shHead}+${limits.shTail} 行 / 抓取 ${limits.fetchChars} 字 / 转存阈值 ${limits.stashAt} 字`,
    );
  }

  async stop(): Promise<void> {
    clearReadMemo();
    resetShellProbe();
    this.host = null;
  }
}

export const OPS: WorldDefinition<OpsConfig> = {
  id: 'ops',
  label: '大肥鱼工具箱',
  defaults: () => cloneDefaults(),
  create: (ctx) =>
    new OpsWorld({
      cfg: ctx.cfg as OpsConfig,
      botDir: ctx.botDir,
      persist: (patch) => ctx.persist(patch as never),
    }),
  describe: {
    // describe.json 就是发给模型的 schema，原样透传，不再二次加工。
    tools: DESCRIBE.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      tags: t.tags,
    })),
    events: [],
  },
};
