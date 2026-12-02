import type { WebService } from '../web/service.js';

export interface AppContext {
  web: WebService;
  tools: {
    register(tool: any): void;
    list(): any[];
  };
}

export interface Preset {
  id: string;
  name: string;
  plugins: Array<{
    name: string;
    inject?: string[]; // 声明依赖，DSH 核心机制
    apply: (ctx: AppContext) => void;
  }>;
}