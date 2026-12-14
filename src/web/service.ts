import type {
  SiteAdapter, WebFetchProvider, WebFetchRequest, WebFetchResult,
  WebSearchProvider, WebSearchRequest, WebSearchResult,
} from './types.js';
import { SearchRouter, type RouterOptions, type SearchStrategy } from './router.js';

/**
 * Web 能力的聚合层：负责注册 provider，并把调用分发给 router。
 * 上层工具只认识 WebService，不关心背后是 API 还是 HTML 抓取。
 */
export class WebService {
  private fetchProviders = new Map<string, WebFetchProvider>();
  private searchProviders = new Map<string, WebSearchProvider>();
  private adapters: SiteAdapter[] = [];
  private router: SearchRouter;

  constructor(routerOpts: RouterOptions = {}) {
    this.router = new SearchRouter(routerOpts);
  }

  registerFetchProvider(p: WebFetchProvider): this {
    this.fetchProviders.set(p.id, p);
    return this;
  }

  /** 注册站点适配器：命中时优先于通用抓取 */
  registerAdapter(a: SiteAdapter): this {
    this.adapters.push(a);
    return this;
  }

  registerSearchProvider(p: WebSearchProvider): this {
    this.searchProviders.set(p.id, p);
    return this;
  }

  get strategy(): SearchStrategy {
    return this.router.strategy;
  }

  set strategy(s: SearchStrategy) {
    this.router.strategy = s;
  }

  listProviders(): { search: string[]; fetch: string[] } {
    return {
      search: [...this.searchProviders.keys()],
      fetch: [...this.fetchProviders.keys()],
    };
  }

  /**
   * 抓取：先问站点适配器（处理反爬站点的结构化读取），再按注册顺序兜底通用后端。
   * 适配器返回 null 或抛错都不影响后续兜底，最终仍有 provider 保底。
   */
  async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
    const providers = [...this.fetchProviders.values()];
    if (providers.length === 0 && this.adapters.length === 0) {
      throw new Error('没有注册任何 fetch provider');
    }

    const errors: string[] = [];

    let parsed: URL | null = null;
    try {
      parsed = new URL(req.url);
    } catch {
      parsed = null;
    }

    if (parsed) {
      for (const a of this.adapters) {
        let matched = false;
        try {
          matched = a.match(parsed);
        } catch {
          matched = false;
        }
        if (!matched) continue;

        try {
          const r = await a.read(parsed, { timeoutMs: req.timeoutMs ?? 15_000 });
          if (r) return r;
          errors.push(`adapter:${a.id}: 未返回可用内容`);
        } catch (e) {
          errors.push(`adapter:${a.id}: ${(e as Error).message}`);
        }
      }
    }

    for (const p of providers) {
      try {
        return await p.fetch(req);
      } catch (e) {
        errors.push(`${p.id}: ${(e as Error).message}`);
      }
    }
    throw new Error(`所有抓取后端都失败了:\n${errors.join('\n')}`);
  }

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    const providers = [...this.searchProviders.values()];
    if (providers.length === 0) throw new Error('没有注册任何 search provider');
    return this.router.dispatch(providers, req);
  }
}