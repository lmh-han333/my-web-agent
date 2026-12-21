import { fetch } from 'undici';
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../types.js';
import { decodeBody, detectCharset, extractLinks, extractTitle, htmlToText } from '../html.js';
import { ocrImageWithStatus, type OcrResult } from '../ocr.js';

const DEFAULT_UA = 'Mozilla/5.0 (compatible; my-web-agent/1.0; +https://github.com/lmh-han333/my-web-agent)';
const DEFAULT_MAX_BYTES = 2_000_000;
/** 图片要整份下下来才能识别，单独放宽上限（超过这个体积的图基本不是榜单/图表） */
const MAX_IMAGE_BYTES = 8_000_000;

/** 只处理文本类内容，二进制直接跳过，避免把图片字节塞进上下文 */
const TEXTUAL = /^(text\/|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml|javascript|ecmascript|x-ndjson))/i;
const IMAGE = /^image\//i;

export interface HttpFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  userAgent?: string;
  /** 图片 OCR 的时间上限。OCR 是本机 CPU 活，和网络抓取的时间没关系，单独给；不传就用 ocr.ts 的默认值/环境变量 */
  ocrTimeoutMs?: number;
}

/**
 * 本次运行里"网络层直接不通"的域名计数。
 * 实测：国内机器抓 youtube / douyin 这类站是稳定 ECONNREFUSED，模型却会一遍遍重抓，
 * 56 秒预算全耗在同一个死域名上，最后只能交占位符。同一个域名失败两次就拉黑，
 * 让工具直接回一句"别再抓了、换来源"，把剩下的步数还给推理。
 */
const unreachableHosts = new Map<string, number>();
const HARD_NET_ERR =
  /ECONNREFUSED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ECONNRESET|EPROTO|CERT_|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|TIMED_OUT|AbortError|aborted/i;

/** 把 undici 层层包裹的错误压成一段可匹配的文本（真码常常藏在 cause 里） */
function netSig(e: unknown): string {
  const err = e as Error & { code?: string; cause?: { code?: string; message?: string } };
  return [err?.name, err?.message, err?.code, err?.cause?.code, err?.cause?.message]
    .filter(Boolean)
    .join(' ');
}

/**
 * 基础抓取后端：undici fetch + 跟随重定向 + 字符集识别 + HTML 转纯文本 + 长度截断。
 * 用 fetch 而不是 axios，是为了和搜索后端共用同一套 undici 依赖。
 */
export function createHttpFetchProvider(opts: HttpFetchOptions = {}): WebFetchProvider {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const userAgent = opts.userAgent ?? DEFAULT_UA;
  // 不在这里定默认值：默认预算（含 OCR_TIMEOUT_MS/OCR_TOTAL_MS）集中在 ocr.ts，
  // 免得两处各写一个 24s/30s 互相打架
  const ocrTimeoutMs = opts.ocrTimeoutMs;

  return {
    id: 'http-fetch',

    async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
      const target = parseHttpUrl(req.url);
      const perTry = req.timeoutMs ?? timeoutMs;
      const host = new URL(target).hostname;

      // 同一域名本次运行已连续失败两次：不再浪费一次 15s 超时，直接把"别抓了"回给模型
      const strikes = unreachableHosts.get(host) ?? 0;
      if (strikes >= 2) {
        throw new Error(
          `${host} 在本机网络不可达（本次运行已实测失败 ${strikes} 次）。不要再抓这个域名，` +
            '改用搜索引擎摘要、镜像站或其它来源，否则会把时间耗光。',
        );
      }

      // 慢站重试：实测某个 102KB 的博文下载要 31 秒，默认窗口会直接超时；
      // 而同一次运行里同样的地址有时 8 秒就回来了 —— 这种抖动重试一次往往就过。
      // 只在明确是"超时"时重试，其它错误（404/证书/被拒）立刻抛，别浪费时间。
      let res: Awaited<ReturnType<typeof fetch>> | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const attemptStarted = Date.now();
        try {
          res = await fetch(target, {
            redirect: 'follow',
            headers: {
              'User-Agent': userAgent,
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
              'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
              ...refererFor(target),
              ...sessionCookieFor(target),
            },
            signal: AbortSignal.timeout(perTry),
          });
          break;
        } catch (e) {
          lastErr = e;
          const sig = netSig(e);
          const aborted = /aborted|timeout|TIMED_OUT|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT/i.test(sig);
          if (!aborted) {
            // 记一次"这个域名真的不通"，两次之后上面的闸门就关上了
            if (HARD_NET_ERR.test(sig)) unreachableHosts.set(host, (unreachableHosts.get(host) ?? 0) + 1);
            throw e;
          }
          // 超时重试只在「这次很快就失败」时做。实测 alignment.anthropic.com 同一个页面
          // 三次下载分别是 9s / 8s / 25s —— 抖的是服务端，慢失败再等一轮还是慢，
          // 只是把 15s×2 的预算白烧掉；快失败（DNS 刚通、连接被打断）才值得立刻再来一次。
          if (Date.now() - attemptStarted > perTry * 0.5) break;
        }
      }
      if (!res) {
        // 两次重试都没回来（多半是死域名一直挂着不响应），同样计一次，别让下一轮再从零等 30 秒
        if (HARD_NET_ERR.test(netSig(lastErr))) {
          unreachableHosts.set(host, (unreachableHosts.get(host) ?? 0) + 1);
        }
        throw lastErr;
      }

      const contentType = res.headers.get('content-type') ?? '';
      const finalUrl = res.url || target;

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} @ ${finalUrl}`);
      }

      // 图片：不转文本，改走本地 OCR。榜单/图表类题目答案常常只画在图上。
      if (IMAGE.test(contentType)) {
        const img = await readCapped(res, MAX_IMAGE_BYTES);
        const ocr = await ocrImageWithStatus(img, { timeoutMs: ocrTimeoutMs });
        return {
          url: req.url,
          finalUrl,
          status: res.status,
          contentType,
          content: describeOcr(ocr, img.byteLength, contentType),
          truncated: false,
          bytes: img.byteLength,
        };
      }

      // 其他二进制内容：不下载正文，直接告诉模型这里没有可读文本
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
      // 传 base：HTML 里的图片要保留成可抓地址（榜单/图表答案常在图里）
      const text = isHtml ? htmlToText(raw, finalUrl) : raw.trim();

      const truncated = text.length > maxChars;
      if (req.links) {
        // 只给链接：翻页/子栏目入口。数量封顶，避免导航站一样的长尾把上下文塞满。
        const links = isHtml ? extractLinks(raw, finalUrl) : [];
        return {
          url: req.url,
          finalUrl,
          status: res.status,
          contentType,
          title,
          content: links.length
            ? `【页面链接】共 ${links.length} 个（同一地址取第一个）\n` +
              links.map((l, i) => `${i + 1}. ${l.text || '(无文字)'} → ${l.url}`).join('\n')
            : '【页面链接】这个页面上没有可用链接（可能是脚本渲染或纯文本）。',
          truncated: false,
          bytes: buf.byteLength,
        };
      }
      // 按关键词取片段：长文档里定位某个数字/句子，只回命中处上下文
      if (req.find && req.find.trim()) {
        const found = findWindows(text, req.find, { window: req.findWindow });
        if (found) {
          return {
            url: req.url,
            finalUrl,
            status: res.status,
            contentType,
            title,
            content:
              `【关键词「${req.find.trim()}」在正文命中 ${found.hits} 处，下面是命中处上下文】\n` +
              found.windows.map((w, i) => `--- 命中 ${i + 1} ---\n${w}`).join('\n\n'),
            truncated: false,
            bytes: buf.byteLength,
          };
        }
        // 没命中：明确说"没找到"，而不是让模型以为整页都没有内容
        const head = text.length > 1_200 ? `${text.slice(0, 1_200)}\n…（后略）` : text;
        return {
          url: req.url,
          finalUrl,
          status: res.status,
          contentType,
          title,
          content:
            `【关键词「${req.find.trim()}」全文未命中（正文共 ${text.length} 字）】` +
            '换一个更短、更常见的词再调用一次 find；也可以直接看下面的开头片段判断页面是不是对的那一页。\n\n' +
            head,
          truncated: text.length > 1_200,
          bytes: buf.byteLength,
        };
      }

      return {
        url: req.url,
        finalUrl,
        status: res.status,
        contentType,
        title,
        content: withFollowUps(isHtml ? raw : '', finalUrl, truncated ? withTail(text, maxChars) : text),
        truncated,
        bytes: buf.byteLength,
      };
    },
  };
}

/**
 * 详情页常常只显示「最近的几条」，完整历史挂在「完整日志 / 更多 / See full log / Download」这类链接后面，
 * 而纯文本化把链接全丢了 —— 于是模型只能看到零星几条，误以为"页面上只有这些"。
 * 实测（bench 复盘）：Dove's Guide 的塔页只列最近几年的变更，题目要的那条 2009 年的改动
 * 在 `See full public log` 指向的 updates.php 里，模型没跟进链接，最后答"抓取受限、无法取得"。
 * 所以这里把「像入口的链接」挑出来附在正文末尾，只挑少量，避免变成导航链接大全。
 */
const FOLLOW_UP_HINT = /(完整|全部|所有|更多|全文|详情|明细|历史|日志|记录|下载|more|all|full|log|history|detail|download|see)/i;

function withFollowUps(html: string, base: string, body: string): string {
  if (!html) return body;
  let links: Array<{ text: string; url: string }>;
  try {
    links = extractLinks(html, base, 120);
  } catch {
    return body;
  }
  const picked = links
    .filter(l => l.text && l.url !== base && FOLLOW_UP_HINT.test(l.text))
    .slice(0, 5);
  if (!picked.length) return body;
  return (
    body +
    '\n\n【可跟进的链接】页面正文可能只是节选，完整记录/明细常挂在这些入口后面：\n' +
    picked.map((l, i) => `${i + 1}. ${l.text} → ${l.url}`).join('\n')
  );
}

/**
 * 长页面里按关键词取片段。
 *
 * 为什么需要：一篇 74,000 字的博文里，题目要的那句话（"broad filter favors recall (3% of tokens)"）
 * 可能落在 40,000 字处；模型只能看到前 8,000 字，就会说"页面上没有这个数字"，
 * 然后不断调大 max_chars 反复重抓——每次都是一整页下载，遇上慢站（实测该页下载 31 秒）就超时，
 * Token 和时间全烧在重复下载上。给定关键词后只回命中处的上下文，一次就够。
 *
 * 返回 null 表示没有命中，调用方据此告诉模型"换个词再找"，而不是让它误判"页面里没有"。
 */
export function findWindows(
  text: string,
  needle: string,
  opts: { window?: number; limit?: number } = {},
): { hits: number; windows: string[] } | null {
  const q = (needle ?? '').trim();
  if (!q) return null;

  const window = Math.max(120, Math.min(1_200, opts.window ?? 500));
  const limit = Math.max(1, Math.min(12, opts.limit ?? 6));
  const hay = text.toLowerCase();

  // 整串先找；整串找不到就退化成"所有词都出现"的逐词定位
  let positions: number[] = [];
  const whole = q.toLowerCase();
  for (let i = hay.indexOf(whole); i !== -1 && positions.length < limit * 4; i = hay.indexOf(whole, i + whole.length)) {
    positions.push(i);
  }
  if (!positions.length) {
    const terms = whole.split(/[\s,，、;；/]+/).filter(w => w.length >= 2);
    if (terms.length < 2) return null;
    const chosen = terms.find(w => hay.includes(w));
    if (!chosen) return null;
    for (let i = hay.indexOf(chosen); i !== -1 && positions.length < limit * 4; i = hay.indexOf(chosen, i + chosen.length)) {
      positions.push(i);
    }
  }
  if (!positions.length) return null;

  // 命中处挨得很近就合并，避免同一段话重复回传
  const windows: string[] = [];
  let lastEnd = -1;
  for (const p of positions) {
    if (windows.length >= limit) break;
    const start = Math.max(0, p - window);
    const end = Math.min(text.length, p + q.length + window);
    if (start <= lastEnd) {
      windows[windows.length - 1] = text.slice(Math.max(0, p - window), end);
    } else {
      windows.push(text.slice(start, end));
    }
    lastEnd = end;
  }

  return { hits: positions.length, windows };
}

/**
 * 长页面截断：保留开头 + 结尾。
 *
 * 为什么不能只保留开头：题目要的字段（"更新时间/最近变更/更新日志"、联系方式、页脚里的备案信息）
 * 在 CMS 站点上普遍排在页面靠后，只取前 N 字会让模型误以为"页面上没有这个字段"。
 * 结尾片段带一句"中间省略"，模型看到就知道是截断而不是缺失，可以调大 max_chars 重抓。
 */
function withTail(text: string, maxChars: number): string {
  const tailLen = Math.min(1_500, Math.floor(maxChars * 0.25));
  const headLen = Math.max(0, maxChars - tailLen);
  const omitted = text.length - headLen - tailLen;
  if (tailLen <= 0 || omitted <= 0) return text.slice(0, maxChars);
  return (
    text.slice(0, headLen) +
    `\n\n…（中间省略 ${omitted} 字）…\n\n` +
    text.slice(text.length - tailLen)
  );
}

/**
 * 图床防盗链：这些 CDN 不带 Referer 直接 403，带上站点首页就 200。
 * 实测（bench 复盘）：微博的榜单图在 wx1.sinaimg.cn，没 Referer 拿回 238 字节的 403 页面，
 * 于是模型以为"图打不开"就放弃了；带上 Referer: https://weibo.com/ 立刻是 90KB 的 JPEG。
 * 只对图片域名加，不影响普通网页抓取。
 */
const REFERER_RULES: Array<{ host: RegExp; referer: string }> = [
  { host: /(^|\.)sinaimg\.cn$/i, referer: 'https://weibo.com/' },
  { host: /(^|\.)weibo\.cn$/i, referer: 'https://weibo.com/' },
  { host: /(^|\.)(zhimg\.com|zhihu\.com)$/i, referer: 'https://www.zhihu.com/' },
  { host: /(^|\.)(douyinpic\.com|douyinstatic\.com|byteimg\.com)$/i, referer: 'https://www.douyin.com/' },
];

export function refererFor(target: string): Record<string, string> {
  let host = '';
  try {
    host = new URL(target).hostname;
  } catch {
    return {};
  }
  for (const rule of REFERER_RULES) {
    if (rule.host.test(host)) return { Referer: rule.referer };
  }
  return {};
}

/**
 * 会话凭据（可选）：有的站点数据本身公开，但对"未登录访客"直接封接口
 * （微博 weibo.com/ajax/* 未登录一律 403、跳登录页）。
 *
 * 只从环境变量读，仓库里不出现任何凭据；没配置时返回空对象，
 * 抓取行为与原来逐字节一致 —— 缺省路径不承担任何凭据风险。
 */
const SESSION_COOKIE_RULES: Array<{ host: RegExp; env: string }> = [
  { host: /(^|\.)(weibo\.com|weibo\.cn)$/i, env: 'WEIBO_COOKIE' },
  { host: /(^|\.)zhihu\.com$/i, env: 'ZHIHU_COOKIE' },
];

export function sessionCookieFor(target: string): Record<string, string> {
  let host = '';
  try {
    host = new URL(target).hostname;
  } catch {
    return {};
  }
  for (const rule of SESSION_COOKIE_RULES) {
    if (!rule.host.test(host)) continue;
    const raw = (process.env[rule.env] ?? '').trim();
    if (!raw) return {};
    // 只接受 k=v; k=v 形态，配置写错时宁可不带，也不要发出畸形请求头
    const first = raw.split(';')[0].trim();
    if (!/^[^=;\s]+=.+$/.test(first)) return {};
    return { Cookie: raw };
  }
  return {};
}

/**
 * 把 OCR 的四种结局翻成模型能据以行动的话。
 *
 * 关键是别让「超时」和「看出来是纯图」混成一句「没识别出文字」——前者再抓一次就能出结果，
 * 后者再抓一百次也没用。这条提示直接决定模型会不会把剩余时间浪费在同一个地址上。
 */
export function describeOcr(ocr: OcrResult, bytes: number, contentType: string): string {
  const head = `content-type: ${contentType}，${bytes} 字节`;

  if (ocr.status === 'ok') {
    return (
      `『图片文字识别结果』（本地 OCR，${head}）\n${ocr.text}\n\n` +
      '（OCR 是逐字比对，形近字、数字和小写字母最容易认错，请结合题目上下文还原后再作答）'
    );
  }

  if (ocr.status === 'timeout') {
    return (
      `[图片，OCR 未在 ${Math.round(ocr.elapsedMs / 1000)}s 内读完] ${head}` +
      '（tesseract 跑完才吐结果，超时就是零输出；大图重抓一次通常能出结果，' +
      '但整题时间有限，最多再试一次，之后就改用文字来源作答）'
    );
  }

  if (ocr.status === 'budget') {
    return `[图片，本次运行的 OCR 时间已用完] ${head}（不要再对图片做识别，改用文字来源作答）`;
  }

  if (ocr.status === 'unavailable') {
    return `[图片，本机未启用 OCR] ${head}（按题目里的文字描述作答）`;
  }

  return (
    `[图片，未识别出文字] ${head}` +
    '（可能是纯图形/照片，或版面太稀疏：换一张图，或改用其它来源的文字描述）'
  );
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