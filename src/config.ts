import 'dotenv/config';
import type { SearchStrategy } from './web/router.js';

export type BackendId = 'deepseek' | 'bing' | 'so360';

export interface AppConfig {
  /** DeepSeek Key，TUI 与检索 API 共用 */
  deepseekApiKey: string;
  /** DeepSeek Agent 检索接口 */
  searchEndpoint: string;
  /** 对话模型服务地址（OpenAI 兼容） */
  llmBaseUrl: string;
  llmModel: string;
  /** 启用的搜索后端，顺序即 fallback 的优先级 */
  searchBackends: BackendId[];
  searchStrategy: SearchStrategy;
  maxResults: number;
  maxSteps: number;
  /** 文件工具的沙箱根目录 */
  workspaceRoot: string;
}

const ALL_BACKENDS: BackendId[] = ['deepseek', 'bing', 'so360'];

function num(v: string | undefined, def: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : def;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const backends = (process.env.SEARCH_BACKENDS ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter((s): s is BackendId => (ALL_BACKENDS as string[]).includes(s));

  const strategy = (process.env.SEARCH_STRATEGY ?? 'parallel').toLowerCase();

  return {
    deepseekApiKey: process.env.DEEPSEEK_API_KEY ?? '',
    searchEndpoint: process.env.DEEPSEEK_SEARCH_URL ?? 'https://api.deepseek.com/v1/tools/search',
    llmBaseUrl: process.env.LLM_BASE_URL ?? 'https://api.deepseek.com',
    llmModel: process.env.LLM_MODEL ?? 'deepseek-chat',
    searchBackends: backends.length ? backends : ALL_BACKENDS,
    searchStrategy: strategy === 'fallback' ? 'fallback' : 'parallel',
    maxResults: num(process.env.SEARCH_MAX_RESULTS, 5),
    maxSteps: num(process.env.AGENT_MAX_STEPS, 4),
    workspaceRoot: process.cwd(),
    ...overrides,
  };
}

/** 把 key 从任何要打印/落盘的字符串里抹掉 */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.split(s).join('[REDACTED]');
  }
  return out;
}