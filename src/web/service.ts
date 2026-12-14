import type {
  WebFetchProvider, WebFetchRequest, WebFetchResult,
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
  private router: SearchRouter;

  constructor(routerOpts: RouterOptions = {}) {
    this.router = new SearchRouter(routerOpts);
  }

  registerFetchProvider(p: WebFetchProvider): this {
    this.fetchProviders.set(p.id, p);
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

  /** 抓取：按注册顺序兜底（通常是 http-fetch，后续可加 playwright / jina reader） */
  async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
    const providers = [...this.fetchProviders.values()];
    if (providers.length === 0) throw new Error('没有注册任何 fetch provider');

    const errors: string[] = [];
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