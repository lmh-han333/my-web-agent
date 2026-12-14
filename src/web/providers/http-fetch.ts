import { fetch } from 'undici';
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../types.js';
import { decodeBody, detectCharset, extractTitle, htmlToText } from '../html.js';

const DEFAULT_UA = 'Mozilla/5.0 (compatible; my-web-agent/1.0; +https://github.com/lmh-han333/my-web-agent)';
const DEFAULT_MAX_BYTES = 2_000_000;

/** 只处理文本类内容，二进制直接跳过，避免把图片字节塞进上下文 */
const TEXTUAL = /^(text\/|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml|javascript|ecmascript|x-ndjson))/i;

export interface HttpFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  userAgent?: string;
}

/**
 * 基础抓取后端：undici fetch + 跟随重定向 + 字符集识别 + HTML 转纯文本 + 长度截断。
 * 用 fetch 而不是 axios，是为了和搜索后端共用同一套 undici 依赖。
 */
export function createHttpFetchProvider(opts: HttpFetchOptions = {}): WebFetchProvider {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const userAgent = opts.userAgent ?? DEFAULT_UA;

  return {
    id: 'http-fetch',

    async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
      const target = parseHttpUrl(req.url);

      const res = await fetch(target, {
        redirect: 'follow',
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(req.timeoutMs ?? timeoutMs),
      });

      const contentType = res.headers.get('content-type') ?? '';
      const finalUrl = res.url || target;

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} @ ${finalUrl}`);
      }

      // 二进制内容：不下载正文，直接告诉模型这里没有可读文本
      if (contentType && !TEXTUAL.test(contentType)) {
        return {
          url: req.url,
          finalUrl,
          status: res.status,
          contentType,
          content: `[非文本内容，已跳过解析] content-type: ${contentType}`,
          truncated: false,
          bytes: 0,
        };
      }

      const buf = await readCapped(res, maxBytes);
      const charset = detectCharset(contentType, buf);
      const raw = decodeBody(buf, charset);
      const maxChars = req.maxChars ?? 20_000;

      const isHtml = /html|xml/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(raw.slice(0, 200));
      const title = isHtml ? extractTitle(raw) : undefined;
      const text = isHtml ? htmlToText(raw) : raw.trim();

      const truncated = text.length > maxChars;
      return {
        url: req.url,
        finalUrl,
        status: res.status,
        contentType,
        title,
        content: truncated ? text.slice(0, maxChars) : text,
        truncated,
        bytes: buf.byteLength,
      };
    },
  };
}

function parseHttpUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`URL 非法: ${raw}`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`只支持 http/https: ${raw}`);
  return u.toString();
}

/** 边读边截断，避免一个大文件把内存和气上下文撑爆 */
async function readCapped(res: { body: AsyncIterable<Uint8Array> | null }, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of res.body) {
    const buf = Buffer.from(chunk);
    chunks.push(buf);
    total += buf.byteLength;
    if (total >= maxBytes) break;
  }

  return Buffer.concat(chunks).subarray(0, maxBytes);
}

// 兼容旧引用
export const httpFetchProvider = createHttpFetchProvider();