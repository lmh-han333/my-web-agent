import { fetch } from 'undici';
import type { WebSearchItem, WebSearchProvider, WebSearchRequest, WebSearchResult } from '../types.js';

export interface DeepSeekSearchOptions {
  apiKey: string;
  /** 默认 https://api.deepseek.com/v1/tools/search */
  endpoint?: string;
  /** 融合权重：这是结构化、带重排分的官方检索，给高一点 */
  weight?: number;
}

interface DeepSeekSearchItem {
  title?: string;
  url?: string;
  summary?: string;
  snippet?: string;
  content?: string;
  date?: string;
  site_name?: string;
  authority?: number;
  rerank_score?: number;
}

/**
 * DeepSeek 官方「Agent 检索」接口（tools/search）。
 * 返回结构化的 title / url / summary / authority / rerank_score，是主力后端。
 */
export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly id = 'deepseek';
  readonly label = 'DeepSeek 检索 API';
  readonly weight: number;

  private apiKey: string;
  private endpoint: string;

  constructor(opts: DeepSeekSearchOptions) {
    if (!opts.apiKey) throw new Error('DeepSeek API Key 未提供，请检查 .env 里的 DEEPSEEK_API_KEY');
    this.apiKey = opts.apiKey;
    this.endpoint = opts.endpoint ?? 'https://api.deepseek.com/v1/tools/search';
    this.weight = opts.weight ?? 1.2;
  }

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    // 多召回一些，融合阶段才有交叉命中的空间
    const count = Math.min(Math.max((req.maxResults ?? 5) * 2, 5), 10);
    const started = Date.now();

    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: req.query, count, need_content: true }),
      signal: AbortSignal.timeout(req.timeoutMs ?? 15_000),
    });

    if (!res.ok) {
      throw new Error(`DeepSeek 检索失败: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }

    const data = (await res.json()) as { results?: DeepSeekSearchItem[] };
    const raw = Array.isArray(data.results) ? data.results : [];

    const results: WebSearchItem[] = raw
      .filter(r => r.url)
      .map(r => ({
        title: cleanTitle(r.title, r.summary, r.site_name, r.url!),
        // 接口返回的 URL 带 #1 这类定位片段，去掉以免影响去重与展示
        url: r.url!.replace(/#.*$/, '').trim(),
        summary: buildSummary(r),
        snippet: r.snippet,
        date: r.date,
        siteName: r.site_name,
        authority: r.authority,
        rerankScore: r.rerank_score,
        sources: [this.id],
      }));

    return {
      query: req.query,
      providerId: this.id,
      results,
      truncated: results.length >= count,
      tookMs: Date.now() - started,
    };
  }
}

/** summary 里常常是整篇正文，给模型的摘要要收一收，别把上下文撑爆 */
function buildSummary(r: DeepSeekSearchItem): string {
  const text = (r.summary || r.snippet || r.content || '').trim();
  if (!text) return '（无摘要）';
  return text.length > 600 ? text.slice(0, 600) + '…' : text;
}

/**
 * 接口偶尔把标题给成 "7" 这种章节号，直接展示没有意义。
 * 依次尝试：原标题 → 正文第一个标题行 → 站点名 → 域名。
 */
function cleanTitle(title: string | undefined, summary: string | undefined, siteName: string | undefined, url: string): string {
  const t = (title ?? '').trim();
  if (t.length >= 3 && !/^[\d.\s]+$/.test(t)) return t;

  const heading = (summary ?? '')
    .split('\n')
    .map(line => line.replace(/^#+\s*/, '').trim())
    .find(line => line.length >= 3 && line.length <= 80 && !/^[\d.\s]+$/.test(line));
  if (heading) return heading;

  if (siteName) return siteName;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return t || url;
  }
}