import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '../types.js';

export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly id = 'deepseek-search';
  private apiKey: string;

  constructor(apiKey: string) {
    if (!apiKey) throw new Error('DeepSeek API Key 未提供，请检查 .env 文件');
    this.apiKey = apiKey;
  }

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    const count = Math.min(req.maxResults ?? 5, 10);
    
    // 使用 DeepSeek 官方 Tools Search 端点
    const res = await fetch('https://api.deepseek.com/v1/tools/search', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: req.query,
        count,
        need_content: true, // 让 API 直接返回网页摘要
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
      throw new Error(`DeepSeek Search 失败: ${res.status} - ${await res.text()}`);
    }

    const data = await res.json() as {
      results: Array<{ title: string; url: string; summary: string; content?: string }>;
    };

    return {
      query: req.query,
      providerId: this.id,
      results: data.results.map(r => ({
        title: r.title,
        url: r.url,
        summary: r.summary,
        content: r.content,
      })),
      truncated: data.results.length >= count,
    };
  }
}