/**
 * describe.json 的读取与缓存：工具 schema 的唯一事实来源。
 *
 * tools.ts 用它派发，args.ts 用它校验入参，两边看的是同一份声明，
 * 不会出现「schema 说必填、实现当成可选」这种错位。
 */
import { readFileSync } from 'node:fs';

import type { ToolSpec } from 'cortico/core/types.ts';

export interface OpsDescribe {
  tools: ToolSpec[];
  events: unknown[];
}

let cache: OpsDescribe | null = null;

/** 从包根读 describe.json（不依赖 import 断言，任何宿主都能跑）。 */
export function loadDescribe(): OpsDescribe {
  if (cache) return cache;
  const file = new URL('../describe.json', import.meta.url);
  cache = JSON.parse(readFileSync(file, 'utf8')) as OpsDescribe;
  return cache;
}

/** 工具名 → 声明，参数守卫按名字查。 */
export function toolSpecs(): Map<string, ToolSpec> {
  const map = new Map<string, ToolSpec>();
  for (const tool of loadDescribe().tools ?? []) if (tool?.name) map.set(tool.name, tool);
  return map;
}
