import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../types.js';

export const httpFetchProvider: WebFetchProvider = {
  id: 'http-fetch',

  async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);

    try {
      const res = await fetch(req.url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; MyAgent/0.1)',
          'Accept': 'text/html,application/xhtml+xml,text/plain',
        },
        redirect: 'follow',
      });

      const contentType = res.headers.get('content-type') ?? '';
      let content = '';

      if (contentType.includes('text/html')) {
        const html = await res.text();
        // 极简 HTML 转纯文本：去掉 script/style，再剥掉所有标签
        content = html
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      } else {
        content = await res.text();
      }

      return {
        url: res.url || req.url,
        content: content.slice(0, 20_000), // 截断，防止上下文爆炸
        status: res.status,
        contentType,
      };
    } finally {
      clearTimeout(timer);
    }
  },
};