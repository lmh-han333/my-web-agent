import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from './types.js';

export type SearchStrategy = 'fallback' | 'parallel';

export class SearchRouter {
  strategy: SearchStrategy = 'fallback'; // 默认策略

  async dispatch(providers: WebSearchProvider[], req: WebSearchRequest): Promise<WebSearchResult> {
    if (this.strategy === 'fallback') {
      return this.fallback(providers, req);
    }
    return this.parallel(providers, req);
  }

  // 策略一：按顺序尝试，一个挂了立刻换下一个
  private async fallback(providers: WebSearchProvider[], req: WebSearchRequest): Promise<WebSearchResult> {
    const errors: string[] = [];
    for (const p of providers) {
      try {
        return await p.search(req);
      } catch (e) {
        errors.push(`${p.id}: ${(e as Error).message}`);
      }
    }
    throw new Error(`所有搜索后端都失败了:\n${errors.join('\n')}`);
  }

  // 策略二：同时发给所有后端，合并去重（并发 + 容错）
  private async parallel(providers: WebSearchProvider[], req: WebSearchRequest): Promise<WebSearchResult> {
    const settled = await Promise.allSettled(
      providers.map(p => p.search(req))
    );

    const successes: WebSearchResult[] = [];
    const errors: string[] = [];

    for (const s of settled) {
      if (s.status === 'fulfilled') {
        successes.push(s.value);
      } else {
        errors.push(s.reason.message);
      }
    }

    if (successes.length === 0) {
      throw new Error(`并发搜索全部失败:\n${errors.join('\n')}`);
    }

    return this.merge(successes, req.query);
  }

  // 按 URL 去重融合结果
  private merge(results: WebSearchResult[], query: string): WebSearchResult {
    const seen = new Set<string>();
    const merged: WebSearchResult['results'] = [];

    for (const r of results) {
      for (const item of r.results) {
        const key = item.url.replace(/\/$/, ''); // 忽略尾部斜杠
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }

    return {
      query,
      providerId: 'merged-parallel',
      results: merged,
      truncated: false,
    };
  }
}