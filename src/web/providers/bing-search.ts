import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '../types.js';

export class BingSearchProvider implements WebSearchProvider {
  readonly id = 'bing-search';

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(req.query)}&count=${req.maxResults ?? 5}`;

    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) throw new Error(`Bing 请求失败: ${res.status}`);

    const html = await res.text();
    const results: WebSearchResult['results'] = [];
    
    // 极简正则提取 Bing 搜索结果标题和链接
    const re = /<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && results.length < (req.maxResults ?? 5)) {
      results.push({
        title: m[2].replace(/<[^>]+>/g, '').trim(),
        url: decodeURIComponent(m[1]),
        summary: 'Bing 兜底结果',
      });
    }

    if (results.length === 0) throw new Error('Bing 返回了 0 条结果');

    return {
      query: req.query,
      providerId: this.id,
      results,
    };
  }
}