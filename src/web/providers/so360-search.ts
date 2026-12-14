import { fetch } from 'undici';
import type { WebSearchItem, WebSearchProvider, WebSearchRequest, WebSearchResult } from '../types.js';
import { decodeEntities, htmlToText, resolveUrl, stripTags } from '../html.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface So360SearchOptions {
  baseUrl?: string;
  weight?: number;
}

/**
 * 360 搜索（无 Key 兜底后端，中文召回好）。
 *
 * 注意：360 的 <a href> 是 so.com/link?m=... 加密跳转，无法直接还原，
 * 但结果块里有 data-mdurl 属性存着真实地址，直接取它即可。
 */
export class So360SearchProvider implements WebSearchProvider {
  readonly id = 'so360';
  readonly label = '360 搜索';
  readonly weight: number;

  private baseUrl: string;

  constructor(opts: So360SearchOptions = {}) {
    this.baseUrl = opts.baseUrl ?? 'https://www.so.com';
    this.weight = opts.weight ?? 0.9;
  }

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    const started = Date.now();
    // 多召回一些，融合阶段才有交叉命中的空间
    const limit = (req.maxResults ?? 5) * 2;
    const url = `${this.baseUrl}/s?q=${encodeURIComponent(req.query)}`;

    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(req.timeoutMs ?? 12_000),
    });
    if (!res.ok) throw new Error(`360 搜索请求失败: HTTP ${res.status}`);

    const html = await res.text();
    if (/安全验证|captcha/i.test(html)) throw new Error('360 搜索触发了验证码');

    const blocks = html.split(/<li class="res-list/).slice(1);
    const items: WebSearchItem[] = [];

    for (const block of blocks) {
      if (items.length >= limit) break;

      const h3 = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(block)?.[1];
      if (!h3) continue;

      const anchor = /<a[^>]*>([\s\S]*?)<\/a>/i.exec(h3);
      const title = stripTags(anchor?.[1] ?? '');
      if (!title) continue;

      const mdurl = /data-mdurl="([^"]+)"/i.exec(h3)?.[1];
      const href = /href="([^"]+)"/i.exec(h3)?.[1];
      const realUrl = resolveUrl(decodeEntities(mdurl ?? href ?? ''), this.baseUrl);
      if (!realUrl || realUrl.includes('so.com/link')) continue;

      const desc = htmlToText(
        /<p[^>]*class="[^"]*res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ??
          /<div[^>]*class="[^"]*res-comm-con[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ??
          '',
      );

      items.push({
        title,
        url: realUrl,
        summary: desc.slice(0, 300) || '（无摘要）',
        sources: [this.id],
      });
    }

    if (items.length === 0) throw new Error('360 搜索返回了 0 条可解析结果');
    return {
      query: req.query,
      providerId: this.id,
      results: items,
      truncated: items.length >= limit,
      tookMs: Date.now() - started,
    };
  }
}