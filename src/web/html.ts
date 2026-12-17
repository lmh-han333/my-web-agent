/**
 * 轻量 HTML 处理工具：不引第三方解析库，够用且可预测。
 * 搜索后端（Bing / 360）和抓取后端（http-fetch）共用。
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…',
  mdash: '—', ndash: '–', middot: '·', copy: '©', reg: '®',
  times: '×', divide: '÷', deg: '°', ensp: ' ', emsp: ' ', thinsp: ' ',
};

export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]*);/gi, (all, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? all);
}

function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

export function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * 把整页 HTML 变成可读纯文本：按块级标签断行，去掉脚本样式与常见噪音区块。
 *
 * base 传入页面最终 URL 时，<img> 会保留成「[图片: 绝对地址]」标记——
 * 榜单、图表类题目的答案常常只画在图片里，纯文本丢图等于丢答案。
 */
export function htmlToText(html: string, base?: string): string {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|canvas|iframe|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, ' ');

  text = text.replace(/<img\b[^>]*>/gi, tag => imageMarker(tag, base) ?? ' ');

  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|dd|dt)>/gi, '\n')
    .replace(/<(li)[^>]*>/gi, '\n· ')
    .replace(/<h([1-6])[^>]*>/gi, '\n');

  text = decodeEntities(text.replace(/<[^>]*>/g, ' '));

  return text
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从 <img> 标签生成一个纯文本标记。
 *
 * 懒加载站点的真实地址常藏在 data-src / data-original 里，src 反而是占位图，
 * 所以按「常见懒加载属性优先」的顺序找地址。
 */
function imageMarker(tag: string, base?: string): string | undefined {
  const attr = (name: string) => new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag)?.[1]?.trim();

  const raw =
    attr('data-src') ??
    attr('data-original') ??
    attr('data-lazy-src') ??
    attr('data-actualsrc') ??
    attr('src');
  if (!raw) return undefined;

  const resolved = /^https?:\/\//i.test(raw) ? raw : base ? resolveUrl(raw, base) : undefined;
  if (!resolved) return undefined;

  const alt = attr('alt');
  return `\n[图片: ${resolved}${alt ? ` 说明:${alt}` : ''}]\n`;
}

export function extractTitle(html: string): string | undefined {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const t = m?.[1] ? stripTags(m[1]) : '';
  return t || undefined;
}

/** 从 Content-Type 或 <meta charset> 里判断字符集（中文站点大量使用 gbk/gb2312） */
export function detectCharset(contentType: string, head: Buffer): string {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return normalizeCharset(fromHeader);

  // meta 只在 head 里出现，先按 latin1 粗读前 4KB 找标签
  const sniff = head.subarray(0, 4096).toString('latin1');
  const fromMeta =
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(sniff)?.[1] ??
    /<meta[^>]+content=["'][^"']*charset=([\w-]+)/i.exec(sniff)?.[1];
  if (fromMeta) return normalizeCharset(fromMeta);

  return 'utf-8';
}

function normalizeCharset(cs: string): string {
  const lower = cs.trim().toLowerCase();
  if (lower === 'gb2312' || lower === 'gbk' || lower === 'gb18030') return 'gb18030';
  return lower;
}

/** 按字符集解码，失败时退回 utf-8 */
export function decodeBody(buf: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }
}

/** Bing 的 /ck/a 跳转链接里，真实地址藏在 u=a1<base64url> 里 */
export function decodeBingRedirect(url: string): string {
  if (!/[?&]u=a1/.test(url)) return url;
  try {
    const u = new URL(url, 'https://www.bing.com');
    const raw = u.searchParams.get('u') ?? '';
    if (!raw.startsWith('a1')) return url;
    const b64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64').toString('utf-8');
    return /^https?:\/\//.test(decoded) ? decoded : url;
  } catch {
    return url;
  }
}

/** 统一成绝对 URL，顺带过滤 javascript: / 空链接 */
export function resolveUrl(href: string, base: string): string | undefined {
  const h = href.trim();
  if (!h || h.startsWith('#') || /^(javascript|mailto|tel):/i.test(h)) return undefined;
  try {
    const u = new URL(decodeEntities(h), base);
    return /^https?:/.test(u.protocol) ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}