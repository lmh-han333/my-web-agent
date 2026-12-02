import type { 
  WebFetchProvider, WebFetchRequest, WebFetchResult,
  WebSearchProvider, WebSearchRequest, WebSearchResult
} from './types.js';
import { SearchRouter } from './router.js';

export class WebService {
  private fetchProviders = new Map<string, WebFetchProvider>();
  private searchProviders = new Map<string, WebSearchProvider>();
  private router = new SearchRouter();

  registerFetchProvider(p: WebFetchProvider) {
    this.fetchProviders.set(p.id, p);
  }

  registerSearchProvider(p: WebSearchProvider) {
    this.searchProviders.set(p.id, p);
  }

  async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
    const providers = [...this.fetchProviders.values()];
    if (providers.length === 0) throw new Error('没有注册任何 fetch provider');

    let lastErr: unknown;
    for (const p of providers) {
      try {
        return await p.fetch(req);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    const providers = [...this.searchProviders.values()];
    if (providers.length === 0) throw new Error('没有注册任何 search provider');
    return this.router.dispatch(providers, req);
  }
}