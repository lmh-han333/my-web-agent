import { fetch } from 'undici';
import type { WebSearchItem, WebSearchProvider, WebSearchRequest, WebSearchResult } from '../types.js';
import { decodeBingRedirect, decodeEntities, htmlToText, resolveUrl, stripTags } from '../html.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface BingSearchOptions {
  /** 国内网络下 cn.bing.com 更稳，可换成 www.bing.com */
  baseUrl?: string;
  weight?: number;
}

/**
 * Bing 网页搜索（无 Key 兜底后端）。
 * 优先解析 HTML 结果列表；HTML 结构变了就退到 RSS（format=rss），两条路都走不通才报错。
 */
export class BingSearchProvider implements WebSearchProvider {
  readonly id = 'bing';
  readonly label = 'Bing 网页';
  readonly weight: number;

  private baseUrl: string;

  constructor(opts: BingSearchOptions = {}) {
    this.baseUrl = opts.baseUrl ?? 'https://cn.bing.com';
    this.weight = opts.weight ?? 1;
  }

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    const started = Date.now();
    // 多召回一些，融合阶段才有交叉命中的空间
    const limit = (req.maxResults ?? 5) * 2;

    let results: WebSearchItem[] = [];
    let htmlError: unknown;

    try {
      results = await this.tryHtml(req, limit);
    } catch (e) {
      htmlError = e;
    }

    if (results.length === 0) {
      try {
        results = await this.tryRss(req, limit);
      } catch (rssError) {
        throw new Error(
          `Bing 两种解析都失败: ${(htmlError as Error)?.message ?? 'HTML 无结果'} / ${(rssError as Error).message}`,
        );
      }
    }

    return {
      query: req.query,
      providerId: this.id,
      results: results.slice(0, limit),
      truncated: results.length >= limit,
      tookMs: Date.now() - started,
    };
  }

  private async tryHtml(req: WebSearchRequest, limit: number): Promise<WebSearchItem[]> {
    const url = `${this.baseUrl}/search?q=${encodeURIComponent(req.query)}&count=${limit}&setlang=zh-CN`;
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(req.timeoutMs ?? 12_000),
    });
    if (!res.ok) throw new Error(`Bing 请求失败: HTTP ${res.status}`);

    const html = await res.text();
    // 每条结果都在 <li class="b_algo"> 里，按块切分比全页正则稳
    const blocks = html.split(/<li class="b_algo"/).slice(1);
    const items: WebSearchItem[] = [];

    for (const block of blocks) {
      if (items.length >= limit) break;
      const anchor = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!anchor) continue;

      const href = decodeEntities(anchor[1]!);
      const realUrl = resolveUrl(decodeBingRedirect(href), this.baseUrl);
      const title = stripTags(anchor[2]!);
      if (!realUrl || !title) continue;

      const summary = extractBingSummary(block);
      items.push({ title, url: realUrl, summary, sources: [this.id] });
    }

    return items;
  }

  private async tryRss(req: WebSearchRequest, limit: number): Promise<WebSearchItem[]> {
    const url = `${this.baseUrl}/search?q=${encodeURIComponent(req.query)}&format=rss&count=${limit}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(req.timeoutMs ?? 12_000),
    });
    if (!res.ok) throw new Error(`Bing RSS 请求失败: HTTP ${res.status}`);

    const xml = await res.text();
    const items: WebSearchItem[] = [];
    const re = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;

    while ((m = re.exec(xml)) !== null && items.length < limit) {
      const chunk = m[1]!;
      const link = decodeEntities(/<link>([\s\S]*?)<\/link>/i.exec(chunk)?.[1]?.trim() ?? '');
      const title = stripTags(/<title>([\s\S]*?)<\/title>/i.exec(chunk)?.[1] ?? '');
      const desc = htmlToText(/<description>([\s\S]*?)<\/description>/i.exec(chunk)?.[1] ?? '');
      if (!link || !title) continue;

      items.push({
        title,
        url: link,
        summary: desc.slice(0, 300) || '（Bing RSS 未提供描述）',
        sources: [this.id],
      });
    }

    if (items.length === 0) throw new Error('Bing 返回了 0 条结果（HTML 与 RSS 均未解析到）');
    return items;
  }
}

/** Bing 的摘要一般在 b_lineclamp 段落里，取不到就退到块内第一个 <p> */
function extractBingSummary(block: string): string {
  const clamp = /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block);
  const firstP = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
  const text = htmlToText(clamp?.[1] ?? firstP?.[1] ?? '');
  return text.slice(0, 300) || '（无摘要）';
}