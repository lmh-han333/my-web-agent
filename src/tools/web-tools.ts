import type { AgentTool } from '../agent.js';
import type { WebService } from '../web/service.js';
import type { WebSearchItem } from '../web/types.js';

export interface WebSearchToolOptions {
  defaultMaxResults?: number;
  /** 单次工具返回给模型的最大字符数，防止上下文爆炸 */
  maxChars?: number;
}

/**
 * web_search：一次检索，多个后端并发融合。
 * 返回给模型的内容里显式标注了「来源后端」，方便模型判断信息是否被交叉印证。
 */
export function createWebSearchTool(web: WebService, opts: WebSearchToolOptions = {}): AgentTool {
  const maxResults = opts.defaultMaxResults ?? 5;
  const maxChars = opts.maxChars ?? 5000;

  return {
    spec: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          '联网搜索。会在 DeepSeek 检索 / Bing / 360 多个后端之间并发查询并融合去重，返回标题、URL、摘要和命中的后端。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词，尽量具体' },
            max_results: { type: 'number', description: `返回条数，默认 ${maxResults}，上限 10` },
          },
          required: ['query'],
        },
      },
    },

    async run(args) {
      const query = String(args.query ?? '').trim();
      if (!query) return 'web_search 失败：query 不能为空';

      const limit = clamp(Number(args.max_results ?? maxResults), 1, 10);
      const started = Date.now();
      const result = await web.search({ query, maxResults: limit });
      const tookMs = Date.now() - started;

      if (result.results.length === 0) {
        return `检索「${query}」没有命中任何结果。${result.errors?.length ? `\n后端错误:\n${result.errors.join('\n')}` : ''}`;
      }

      const lines: string[] = [
        `检索「${query}」命中 ${result.results.length} 条（融合后端: ${result.providerId}，耗时 ${tookMs}ms）`,
      ];

      // 结果里若出现被适配器接管的站点（如知乎用户主页），顺手取回结构化读数，
      // 免得模型因为「不想再抓一次网页」而退回用旧统计外推。
      const readings = await enrichWithSiteReadings(web, result.results);
      if (readings.size > 0) {
        lines.push('', '『平台结构化读数』（来自站点公开接口，抓取时刻见末行，可直接作为答案依据）');
        for (const [url, text] of readings) lines.push(`- ${summarizeReading(text)}`, `  来源: ${url}`);
      }

      result.results.forEach((item, i) => {
        lines.push('', formatItem(item, i + 1));
      });

      // 题目问「某人获赞/播放量最高的那条内容」时，模型最容易的错法是拿第一条结果就下结论。
      // 这里把摘要里能读到的热度数字抽出来排序，给它一张可以直接比较的表。
      const ranked = rankByEngagement(result.results);
      if (ranked.length >= 2) {
        lines.push('', '『候选热度排序』（同上结果的摘要热度数字，供"最高赞/最高播放"类问题比较，数值越大越热）');
        ranked.forEach((r, i) => {
          lines.push(`${i + 1}. ${formatEngagement(r.value)} · ${r.item.title} · ${r.item.url}`);
        });
      }

      if (result.errors?.length) {
        lines.push('', `部分后端降级: ${result.errors.join('；')}`);
      }

      return truncate(lines.join('\n'), maxChars);
    },
  };
}

/** web_fetch：抓正文。返回纯文本，标注最终 URL（跟过重定向）与是否被截断 */
export function createWebFetchTool(web: WebService, opts: { maxChars?: number } = {}): AgentTool {
  const returnCap = opts.maxChars ?? 6000;

  return {
    spec: {
      type: 'function',
      function: {
        name: 'web_fetch',
        description:
          '抓取指定 URL 并转成纯文本（自动识别 gbk/utf-8 编码、跟随重定向、去掉脚本样式）。' +
          '若 URL 本身就是图片，会自动做本地 OCR 返回识别出的文字；' +
          '页面里出现的图片会以「[图片: 地址]」标注，需要图中的榜单/图表内容时再对这些地址调用一次 web_fetch。' +
          '设 links=true 时不返回正文，只列出页面上的链接（翻页、找栏目入口用，别去猜 list2.htm 这类序号地址）。' +
          '设 find="几个词" 时只要正文里命中该词处的上下文——长文章里找一个具体数字/句子，用它比调大 max_chars 更省时。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '完整 URL，必须以 http:// 或 https:// 开头' },
            max_chars: { type: 'number', description: '返回正文的最大字符数，默认 6000' },
            links: { type: 'boolean', description: '只要页面链接列表（翻页/子栏目），不要正文' },
            find: {
              type: 'string',
              description: '在正文里按关键词取片段：只返回到命中处的上下文（例：find="broad filter"）。长页面找具体数字用它，别反复调大 max_chars',
            },
          },
          required: ['url'],
        },
      },
    },

    async run(args) {
      const url = String(args.url ?? '').trim();
      if (!url) return 'web_fetch 失败：url 不能为空';

      const links = args.links === true || args.links === 'true';
      const find = typeof args.find === 'string' ? args.find.trim() : '';
      const want = clamp(Number(args.max_chars ?? returnCap), 500, 20000);
      // 慢站（实测有整页下载要 19~31 秒的博客）给足单次窗口，provider 内部对超时自动重试一次；
      // 15s × 2 是上限，既够等冷启动，也不至于在被封锁的站点上把预算耗光
      const r = await web.fetch({ url, maxChars: want, links, find: find || undefined, timeoutMs: 15_000 });

      const header = [
        `URL: ${r.finalUrl}${r.finalUrl !== url ? `（原始: ${url}）` : ''}`,
        r.title ? `标题: ${r.title}` : '',
        `状态: HTTP ${r.status} | 类型: ${r.contentType || '未知'} | 抓取 ${r.bytes ?? 0} 字节`,
      ]
        .filter(Boolean)
        .join('\n');

      const body = r.content.trim()
        ? `${r.content}${r.truncated ? '\n\n（内容过长，已截断）' : ''}`
        : '（这个页面没有可提取的正文：可能是 JS 渲染、需要登录或被反爬拦截。换一个来源，或直接用搜索摘要作答。）';

      // 页面里的图常常就是榜单/图表本体，正文里一个字都没有——直接把"下一步该抓哪张图"点出来
      const images = [...body.matchAll(/\[图片: (\S+?)(?:\s+说明:[^\]]*)?\]/g)].map(m => m[1]);
      const imageHint = images.length
        ? `\n\n（本页有 ${images.length} 张图，含榜单/图表时对其中的地址再调用一次 web_fetch 即可得到图内文字：${images
            .slice(0, 3)
            .join(' ')}）`
        : '';

      return `${header}\n\n${body}${imageHint}`;
    },
  };
}

/**
 * 检索结果里出现「被站点适配器接管」的链接时，顺手取回结构化读数。
 * 候选 URL 包含结果自身的 URL，以及摘要正文里出现的 URL
 * （很多页面会在正文里引用当事人主页，如知乎问答里的 zhihu.com/people/xxx）。
 * 只取前 2 个，避免一次检索拖慢整轮。
 */
async function enrichWithSiteReadings(
  web: WebService,
  items: WebSearchItem[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  // 适配器是可选能力：极简的 WebService 实现（或测试替身）可以没有它
  if (typeof web.matchAdapter !== 'function' || typeof web.describeSite !== 'function') return out;

  const urlRe = /https?:\/\/[^\s)\]"'”，。；]+/g;

  const candidates: string[] = [];
  for (const it of items) {
    const found = [it.url, ...(it.summary.match(urlRe) ?? [])];
    for (const raw of found) {
      const u = raw.replace(/[.,;)]+$/, '');
      if (!web.matchAdapter(u)) continue;
      if (!candidates.includes(u)) candidates.push(u);
    }
  }

  for (const url of candidates.slice(0, 2)) {
    try {
      const r = await web.describeSite(url, 8_000);
      if (r?.text) out.set(url, r.text);
    } catch {
      // 取不到就算了，不阻塞检索结果
    }
  }
  return out;
}

/** 把结构化读数压成一行：只保留「标签：数字」和抓取时刻 */
function summarizeReading(text: string): string {
  const picked: string[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (/^[^\s：]{1,8}：\d+$/.test(t) || /^抓取时刻：/.test(t)) picked.push(t);
  }
  return picked.length ? picked.join(' | ') : text.replace(/\s+/g, ' ').slice(0, 200);
}

function formatItem(item: WebSearchItem, index: number): string {
  const meta = [
    item.sources?.length ? `来源: ${item.sources.join(' + ')}` : '',
    item.authority != null ? `权威度: ${item.authority}/5` : '',
    item.date ? `时间: ${item.date.slice(0, 10)}` : '',
    item.siteName ? `站点: ${item.siteName}` : '',
  ]
    .filter(Boolean)
    .join(' | ');

  return [
    `[${index}] ${item.title}`,
    `    URL: ${item.url}`,
    meta ? `    ${meta}` : '',
    `    摘要: ${item.summary.replace(/\s+/g, ' ').slice(0, 400)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * 从摘要里抽「热度」数字：赞同 1.2 万、播放量 180 万、点赞 3400、观看 12.3w…
 *
 * 只认「指标词 + 紧邻数字」这种明确搭配，避免把正文里的年份、页码当成热度。
 * 抽不到就返回 null，宁缺勿错——排错序比不排序更糟。
 */
export function engagementOf(text: string): number | null {
  const src = (text ?? '').replace(/\s+/g, ' ');
  const re =
    /(赞同|点赞|获赞|赞|播放量|播放|观看|浏览量|浏览|阅读量|阅读|收藏)\s*(?:数|量|次数)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(万|亿|w|W|k|K)?/g;

  let best: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const raw = Number(m[2]);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const unit = m[3];
    const factor =
      unit === '万' || unit === 'w' || unit === 'W'
        ? 1e4
        : unit === '亿'
          ? 1e8
          : unit === 'k' || unit === 'K'
            ? 1e3
            : 1;
    const value = raw * factor;
    if (best == null || value > best) best = value;
  }
  return best;
}

export function formatEngagement(value: number): string {
  if (value >= 1e8) return `${trimZero(value / 1e8)}亿`;
  if (value >= 1e4) return `${trimZero(value / 1e4)}万`;
  return String(Math.round(value));
}

function trimZero(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}

/** 把搜索结果按摘要里的热度数字降序排一张候选表，供「最热那条」类问题比较 */
function rankByEngagement(items: WebSearchItem[]): { item: WebSearchItem; value: number }[] {
  const ranked: { item: WebSearchItem; value: number }[] = [];
  for (const item of items) {
    const value = engagementOf(`${item.title} ${item.summary}`);
    if (value != null) ranked.push({ item, value });
  }
  return ranked.sort((a, b) => b.value - a.value);
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(Math.max(n, lo), hi);
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '\n…（结果过长，已截断）' : text;
}