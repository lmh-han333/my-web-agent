import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from './types.js';
import { mergeResultSets, type FusionInput } from './normalize.js';

export type SearchStrategy = 'fallback' | 'parallel';

export interface RouterOptions {
  strategy?: SearchStrategy;
  /** 每个后端的超时（毫秒），到点即视为失败 */
  perProviderTimeoutMs?: number;
  /** 融合后保留条数 */
  limit?: number;
}

/**
 * 多后端调度器。
 *
 * fallback：按注册顺序逐个尝试，第一个「有结果」的后端胜出；
 * parallel：并发调用所有后端，用 RRF 融合去重（同一个网页被多个后端命中会加分）。
 */
export class SearchRouter {
  strategy: SearchStrategy;
  private perProviderTimeoutMs: number;
  private limit: number;

  constructor(opts: RouterOptions = {}) {
    this.strategy = opts.strategy ?? 'parallel';
    this.perProviderTimeoutMs = opts.perProviderTimeoutMs ?? 15_000;
    this.limit = opts.limit ?? 8;
  }

  async dispatch(providers: WebSearchProvider[], req: WebSearchRequest): Promise<WebSearchResult> {
    if (providers.length === 0) throw new Error('没有注册任何 search provider');
    const limit = req.maxResults ?? this.limit;

    return this.strategy === 'parallel'
      ? this.parallel(providers, req, limit)
      : this.fallback(providers, req, limit);
  }

  private async fallback(
    providers: WebSearchProvider[],
    req: WebSearchRequest,
    limit: number,
  ): Promise<WebSearchResult> {
    const errors: string[] = [];

    for (const p of providers) {
      const started = Date.now();
      try {
        const r = await this.withTimeout(p, req);
        if (r.results.length > 0) {
          return {
            ...r,
            results: r.results.slice(0, limit),
            tookMs: Date.now() - started,
            truncated: r.results.length > limit,
            errors: errors.length ? errors : undefined,
          };
        }
        errors.push(`${p.id}: 返回 0 条结果`);
      } catch (e) {
        errors.push(`${p.id}: ${(e as Error).message}`);
      }
    }

    throw new Error(`所有搜索后端都失败了:\n${errors.join('\n')}`);
  }

  private async parallel(
    providers: WebSearchProvider[],
    req: WebSearchRequest,
    limit: number,
  ): Promise<WebSearchResult> {
    const settled = await Promise.allSettled(providers.map(p => this.withTimeout(p, req)));

    const inputs: FusionInput[] = [];
    const errors: string[] = [];

    settled.forEach((s, i) => {
      const id = providers[i]?.id ?? `provider#${i}`;
      if (s.status === 'fulfilled' && s.value.results.length > 0) {
        inputs.push({ providerId: s.value.providerId, weight: providers[i]?.weight ?? 1, results: s.value.results });
      } else if (s.status === 'fulfilled') {
        errors.push(`${id}: 返回 0 条结果`);
      } else {
        errors.push(`${id}: ${(s.reason as Error)?.message ?? String(s.reason)}`);
      }
    });

    if (inputs.length === 0) {
      throw new Error(`并发搜索全部失败:\n${errors.join('\n')}`);
    }

    return mergeResultSets(req.query, inputs, errors, limit);
  }

  /** 给单个后端套一层超时，避免某个后端把整轮对话拖死 */
  private async withTimeout(p: WebSearchProvider, req: WebSearchRequest): Promise<WebSearchResult> {
    const timeout = req.timeoutMs ?? this.perProviderTimeoutMs;
    let timer: NodeJS.Timeout | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`超时 ${timeout}ms`)), timeout);
      timer.unref?.();
    });

    try {
      return await Promise.race([p.search({ ...req, timeoutMs: timeout }), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}