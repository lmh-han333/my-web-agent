import type { AgentTool } from '../agent.js';
import type { AppConfig } from '../config.js';
import type { LlmClient } from '../llm.js';
import type { WebService } from '../web/service.js';

/** 工具注册表：插件往里塞工具，Agent 启动时一次性取走 */
export interface ToolRegistry {
  register(tool: AgentTool): void;
  list(): AgentTool[];
  get(name: string): AgentTool | undefined;
}

/**
 * 插件运行上下文。
 * key 既是插件之间共享的依赖，也是 inject 声明里检查的对象。
 */
export interface AppContext {
  config: AppConfig;
  web: WebService;
  tools: ToolRegistry;
  /** 只有需要模型的插件才会注入它 */
  llm?: LlmClient;
  /** 宿主注入的钩子，例如 bench 需要收集写出的产物 */
  hooks?: {
    onFileWrite?: (relPath: string, absPath: string, bytes: number) => void;
  };
}

export interface PresetPlugin {
  name: string;
  /** 依赖的上下文 key，也允许写其它插件名（会先加载那个插件） */
  inject?: string[];
  apply(ctx: AppContext): void;
}

export interface Preset {
  id: string;
  name: string;
  plugins: PresetPlugin[];
}