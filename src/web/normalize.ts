import type { WebSearchItem, WebSearchResult } from './types.js';

/** 常见的跟踪参数，融合去重时要剔除 */
const TRACKING_PARAM = /^(utm_[a-z]+|spm|trk|trk_?id|from|ref|referrer|source|fbclid|gclid|msclkid|_hsenc|_hsmi|share_?[a-z]*|s_cid|vd_source)$/i;

/**
 * 把 URL 归一化成可用于去重比较的 key。
 * - 统一小写 host、去掉 www. 前缀与末尾斜杠
 * - 丢掉 hash 与跟踪参数
 * - 保留 query 里真正有语义的部分（排序，保证稳定）
 */
export function normalizeUrl(raw: string): string {
  if (!raw) return '';
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return raw.trim().toLowerCase();
  }

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !TRACKING_PARAM.test(k))
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const search = params.length
    ? '?' + params.map(([k, v]) => `${k}=${v}`).join('&')
    : '';

  const path = u.pathname.replace(/\/+$/, '');
  return `${host}${path}${search}`;
}

export interface FusionInput {
  providerId: string;
  weight?: number;
  results: WebSearchItem[];
}

export interface FusionOptions {
  /** RRF 平滑常数，越大越弱化头部差距 */
  k?: number;
  /** 融合后保留条数 */
  limit?: number;
  /** 交叉命中的额外加分（多个后端都返回同一条，说明更可信） */
  crossHitBonus?: number;
}

/**
 * Reciprocal Rank Fusion：
 *   score = Σ weight_i / (k + rank_i)
 * 好处是不需要各后端分数量纲一致（Bing 没有分、DeepSeek 给的是 rerank_score），
 * 只依赖排名，工程上最稳。
 */
export function fuseSearchResults(inputs: FusionInput[], opts: FusionOptions = {}): WebSearchItem[] {
  // k 取 10 而不是 RRF 常见的 60：各后端召回条数少（5~10 条），
  // k 太大会把排名差异抹平，导致「条数多的后端」直接垄断头部
  const k = opts.k ?? 10;
  const limit = opts.limit ?? 8;
  const crossHitBonus = opts.crossHitBonus ?? 0.02;

  const merged = new Map<string, WebSearchItem & { sources: string[]; score: number }>();

  for (const input of inputs) {
    const weight = input.weight ?? 1;
    input.results.forEach((item, idx) => {
      const key = normalizeUrl(item.url);
      if (!key) return;

      const rank = idx + 1;
      const gain = weight / (k + rank);

      const exist = merged.get(key);
      if (!exist) {
        merged.set(key, {
          ...item,
          sources: [input.providerId],
          score: gain,
        });
        return;
      }

      exist.score += gain;
      if (!exist.sources.includes(input.providerId)) {
        exist.sources.push(input.providerId);
        exist.score += crossHitBonus;
      }
      // 摘要取更完整的那份
      if ((item.summary?.length ?? 0) > (exist.summary?.length ?? 0)) {
        exist.summary = item.summary;
      }
      if (!exist.snippet && item.snippet) exist.snippet = item.snippet;
      if (!exist.date && item.date) exist.date = item.date;
      if (!exist.siteName && item.siteName) exist.siteName = item.siteName;
      if (exist.authority == null && item.authority != null) exist.authority = item.authority;
    });
  }

  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(item => ({ ...item, score: Number(item.score.toFixed(6)) }));
}

/** 把多个后端结果融合成一个 WebSearchResult，同时保留各后端错误信息 */
export function mergeResultSets(
  query: string,
  inputs: FusionInput[],
  errors: string[],
  limit = 8,
): WebSearchResult {
  const results = fuseSearchResults(inputs, { limit });
  return {
    query,
    providerId: inputs.length > 1 ? `fusion(${inputs.map(i => i.providerId).join('+')})` : inputs[0]?.providerId ?? 'none',
    results,
    truncated: results.length >= limit,
    errors: errors.length ? errors : undefined,
  };
}