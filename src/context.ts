import type { AgentTool } from './agent.js';
import type { AppConfig } from './config.js';
import type { LlmClient } from './llm.js';
import type { AppContext, ToolRegistry } from './preset/types.js';
import { PresetContainer } from './preset/container.js';
import { webPreset } from './preset/web-preset.js';
import { WebService } from './web/service.js';

export interface ContextHooks {
  onFileWrite?: (relPath: string, absPath: string, bytes: number) => void;
}

export interface BuiltContext {
  ctx: AppContext;
  /** 插件实际加载顺序，启动时打印出来便于演示 */
  order: string[];
  tools: AgentTool[];
}

/**
 * 装配整个应用的上下文：注册表 + WebService + 插件加载。
 * TUI 和 bench CLI 共用这个函数，保证两条入口的能力完全一致。
 */
export function createAppContext(
  config: AppConfig,
  opts: { llm?: LlmClient; hooks?: ContextHooks } = {},
): BuiltContext {
  const registry = createToolRegistry();
  const web = new WebService({ strategy: config.searchStrategy, limit: config.maxResults });

  const ctx: AppContext = {
    config,
    web,
    tools: registry,
    llm: opts.llm,
    hooks: opts.hooks,
  };

  const order = new PresetContainer(ctx).loadPreset(webPreset);
  return { ctx, order, tools: registry.list() };
}

function createToolRegistry(): ToolRegistry {
  const map = new Map<string, AgentTool>();
  return {
    register(tool: AgentTool) {
      map.set(tool.spec.function.name, tool);
    },
    list() {
      return [...map.values()];
    },
    get(name: string) {
      return map.get(name);
    },
  };
}