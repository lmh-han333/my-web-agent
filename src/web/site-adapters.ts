import { fetch } from 'undici';
import type { SiteAdapter, WebFetchResult } from './types.js';
import { sessionCookieFor } from './providers/http-fetch.js';
import { ocrImageWithStatus } from './ocr.js';

/**
 * 站点适配器：有些站点的页面被反爬挡住（403 / 登录墙），但它的公开 API 仍可读。
 * 适配器就是「这个 URL 我知道怎么读」的插件——命中就先走它，失败再回退通用抓取。
 *
 * 这样做的意义：模型只需要按正常方式 web_fetch 一个主页 URL，
 * 就能拿到结构化计数，而不需要知道反爬细节。
 */

/** 移动端 UA：知乎对移动 UA 的公开接口限制更松（web UA 直接 40353 要求登录） */
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

/** 想从接口要到的计数字段；字段名 → 中文标签 */
export const ZHIHU_COUNT_FIELDS: Record<string, string> = {
  answer_count: '回答数',
  articles_count: '文章数',
  question_count: '提问数',
  pins_count: '想法数',
  columns_count: '专栏数',
  follower_count: '关注者数',
  voteup_count: '获赞数',
  thanked_count: '感谢数',
};

/**
 * 从知乎相关 URL 里取用户 token。
 * 支持三种形式：
 *   - /people/{token}、/org/{token}（用户主页，HTML 会 403）
 *   - /api/v4/members/{token}（模型有时会直接猜这个接口地址）
 * token 可能是中文或用户 ID。不是知乎用户相关页面时返回 null。
 */
export function zhihuMemberToken(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)zhihu\.com$/i.test(u.hostname)) return null;

  const m =
    u.pathname.match(/^\/(?:people|org)\/([^/]+)\/?$/i) ??
    u.pathname.match(/^\/api\/v4\/members\/([^/]+)\/?$/i);
  if (!m) return null;

  const token = m[1];
  if (!token || token === 'undefined') return null;
  try {
    return decodeURIComponent(token);
  } catch {
    return token;
  }
}

/** 把 Asia/Shanghai 的当前时刻格式化成 "2026-12-14 21:50" */
export function shanghaiNow(now: Date = new Date()): string {
  const t = new Date(now.getTime() + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}

/**
 * 把知乎成员接口返回的 JSON 渲染成给模型读的纯文本。
 * 只渲染真实存在的数字字段，字段缺失就跳过（接口的 include 行为会变）。
 */
export function renderZhihuMember(member: Record<string, unknown>, opts: { apiUrl?: string; now?: Date } = {}): string {
  const name = typeof member.name === 'string' ? member.name : '(未知)';
  const token = typeof member.url_token === 'string' ? member.url_token : '';
  const headline = typeof member.headline === 'string' ? member.headline.trim() : '';

  const lines: string[] = [
    `知乎用户「${name}」${token ? `（url_token: ${token}）` : ''} 的公开计数`,
    '来源：知乎公开接口 api/v4/members（页面正文被反爬拦截时改走这里，数值与主页显示的计数同源）',
  ];
  if (headline) {
    // 标题措辞要小心：知乎的 headline 是用户自填的「一句话介绍」，不是平台认证的职业；
    // 上一轮 bench 里模型把简介里的"军事爱好者"当成职业答案，就是这里没标清楚。
    lines.push(`一句话介绍（用户自填，不等于平台认证的职业）：${headline.slice(0, 120)}`);
  }
  if (typeof member.ip_info === 'string' && member.ip_info.trim()) {
    lines.push(`IP 属地（平台显示）：${member.ip_info.trim()}`);
  }
  if (typeof member.gender === 'number' && member.gender > 0) {
    lines.push(`性别（平台显示）：${member.gender === 1 ? '男' : '女'}`);
  }
  lines.push('');

  let rendered = 0;
  for (const [field, label] of Object.entries(ZHIHU_COUNT_FIELDS)) {
    const v = member[field];
    if (typeof v === 'number' && Number.isFinite(v)) {
      lines.push(`${label}：${v}`);
      rendered++;
    }
  }

  if (rendered === 0) {
    lines.push('（接口没有返回任何计数字段：可能需要登录，或参数 include 未被接受）');
  }

  lines.push('');
  lines.push(`抓取时刻：${shanghaiNow(opts.now)}（UTC+8）`);
  lines.push(
    '口径提示：以上是抓取时刻该平台页面显示的实时值，会随用户在平台上继续发布而增长；' +
      '回答这类「截至某日多少」的问题时，应以最接近目标日期的实时值为准，并说明抓取时刻。',
  );
  if (opts.apiUrl) lines.push(`接口：${opts.apiUrl}`);

  return lines.join('\n');
}

/**
 * 「某用户获赞最高的回答属于什么领域」这类题，光有计数答不出来：
 * 必须知道他的高赞回答挂在哪类问题下。这里按赞同数排序取前几条，
 * 再回到问题页抠该问题的话题标签（接口 /questions/{id} 需要签名，页面 HTML 反而能读）。
 */
export function renderZhihuTopAnswers(
  answers: Array<{ title?: string; qid?: string; topics?: string[]; created?: number }>,
  opts: { token: string; apiUrl?: string; topicSource?: string } = { token: '' },
): string {
  if (!answers.length) return '';
  const lines = [
    `知乎用户「${opts.token}」按赞同数从高到低的前 ${answers.length} 个回答`,
    '来源：api/v4/members/<token>/answers?sort_by=voteups（注意：order_by=voteups 是无效参数，会退回按时间排序）',
  ];
  answers.forEach((a, i) => {
    const bits = [`${i + 1}. ${a.title || '(无标题)'}`];
    if (a.qid) bits.push(`qid=${a.qid}`);
    if (a.created) bits.push(`发布于 ${shanghaiNow(new Date(a.created * 1000))}`);
    lines.push(bits.join(' · '));
    if (a.topics?.length) lines.push(`   该问题的话题标签：${a.topics.join('、')}`);
    else lines.push('   该问题的话题标签：未取到');
  });
  lines.push('');
  lines.push('提示：问「属于哪个领域/话题」时，答案就是上面那个话题标签本身，优先取最靠前那条回答的话题。');
  if (opts.topicSource) lines.push(`话题来源：${opts.topicSource}`);
  if (opts.apiUrl) lines.push(`接口：${opts.apiUrl}`);
  return lines.join('\n');
}

/** 从问题页 HTML 里抠话题名（页面里是 "topics":[{..."name":"xxx"...}]） */
export function topicsFromQuestionHtml(html: string): string[] {
  const m = html.match(/"topics"\s*:\s*\[(.{0,4000}?)\]/s);
  if (!m) return [];
  const names = [...m[1].matchAll(/"name"\s*:\s*"([^"]{1,24})"/g)].map(x => x[1]);
  return [...new Set(names)].slice(0, 6);
}

/**
 * 知乎用户主页适配器：命中 /people/{token} 时改走公开 API。
 * 失败返回 null，让 WebService 回退到通用 HTML 抓取。
 */
export function createZhihuMemberAdapter(): SiteAdapter {
  return {
    id: 'zhihu-member',

    match(url: URL): boolean {
      return zhihuMemberToken(url.toString()) !== null;
    },

    async read(url: URL, opts: { timeoutMs: number }): Promise<WebFetchResult | null> {
      const token = zhihuMemberToken(url.toString());
      if (!token) return null;

      const include = Object.keys(ZHIHU_COUNT_FIELDS).join(',');
      const apiUrl = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(token)}?include=${include}`;
      const cookie = sessionCookieFor('https://www.zhihu.com/');
      const deadline = Date.now() + Math.min(opts.timeoutMs, 12_000);

      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': MOBILE_UA,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Referer: `https://www.zhihu.com/people/${encodeURIComponent(token)}`,
          ...cookie,
        },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });

      if (!res.ok) return null;

      const body = (await res.text()).slice(0, 200_000);
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return null;
      }

      // 知乎的失败响应是 { error: {...} }，没有计数就交给通用抓取再试
      if (json.error || typeof json.name !== 'string') return null;

      let content = renderZhihuMember(json, { apiUrl });
      const answersUrl = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(token)}/answers?include=data%5B%2A%5D.question.title&limit=5&offset=0&sort_by=voteups`;
      try {
        const ares = await fetch(answersUrl, {
          headers: {
            'User-Agent': MOBILE_UA,
            Accept: 'application/json, text/plain, */*',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            Referer: `https://www.zhihu.com/people/${encodeURIComponent(token)}/answers`,
            ...cookie,
          },
          signal: AbortSignal.timeout(Math.max(2_000, Math.min(8_000, deadline - Date.now()))),
        });
        if (ares.ok) {
          const ajson = (await ares.json()) as { data?: Array<Record<string, unknown>> };
          const list = (ajson.data ?? []).map(a => {
            const q = (a.question ?? {}) as Record<string, unknown>;
            return {
              title: typeof q.title === 'string' ? q.title : '',
              qid: q.id != null ? String(q.id) : '',
              created: typeof a.created_time === 'number' ? a.created_time : undefined,
              topics: [] as string[],
            };
          });
          // 只给最靠前两条回问题页抓话题，避免把整个预算耗在这里
          for (const item of list.slice(0, 2)) {
            if (!item.qid || Date.now() > deadline) continue;
            try {
              const qres = await fetch(`https://www.zhihu.com/question/${item.qid}`, {
                headers: {
                  'User-Agent': MOBILE_UA,
                  'Accept-Language': 'zh-CN,zh;q=0.9',
                  Referer: 'https://www.zhihu.com/',
                  ...cookie,
                },
                signal: AbortSignal.timeout(Math.max(2_000, Math.min(6_000, deadline - Date.now()))),
              });
              if (qres.ok) item.topics = topicsFromQuestionHtml(await qres.text());
            } catch {
              // 话题取不到就留空，不阻断整页
            }
          }
          const extra = renderZhihuTopAnswers(list, {
            token,
            apiUrl: answersUrl,
            topicSource: `https://www.zhihu.com/question/<qid> 页面的 topics 字段`,
          });
          if (extra) content = `${content}\n\n${extra}`;
        }
      } catch {
        // 高赞回答列表失败不影响主页计数
      }

      return {
        url: url.toString(),
        finalUrl: apiUrl,
        status: res.status,
        contentType: 'application/json',
        title: `知乎用户 ${String(json.name)}`,
        content,
        truncated: body.length >= 200_000,
        bytes: body.length,
      };
    },
  };
}

/** 当前内置的适配器列表 */
export function defaultSiteAdapters(): SiteAdapter[] {
  return [createZhihuMemberAdapter(), createWeiboStatusAdapter(), createWeiboProfileAdapter()];
}

// ============ 微博单条状态 ============

const WEIBO_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * 从微博链接里取状态 id。
 *
 * 认这几种（搜索结果与模型自己猜的地址里实际出现的形态）：
 *   - weibo.com/2/detail/5376109107480845
 *   - weibo.com/detail/<id>、weibo.com/<uid>/<id>
 *   - m.weibo.cn/detail/<id>、m.weibo.cn/status/<id>
 *   - m.weibo.cn/api/statuses/show?id=<id>、weibo.com/ajax/statuses/show?id=<id>
 *     （模型常直接猜接口；认出来就由适配器补齐 cookie，否则原样抓必 403）
 * 主页 /u/<uid>、/n/<昵称> 不是状态，返回 null。
 */
export function weiboStatusId(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)weibo\.(com|cn)$/i.test(u.hostname)) return null;

  // 接口形态：id 在查询串里
  if (/(?:^|\/)(?:api\/statuses\/show|ajax\/statuses\/show)$/i.test(u.pathname)) {
    const q = u.searchParams.get('id') ?? '';
    if (/^\d{6,}$/.test(q)) return q;
  }

  const m =
    u.pathname.match(/^\/(?:\d+\/)?(?:detail|status)\/([A-Za-z0-9]{6,})\/?$/) ??
    u.pathname.match(/^\/(?:u\/)?\d{5,}\/([A-Za-z0-9]{6,})\/?$/);
  return m?.[1] ?? null;
}

/** 微博配图走 wx1.sinaimg.cn（大图），抓取时要带 Referer，http-fetch 里已按图床配好 */
export function weiboImageUrl(picId: string): string {
  return `https://wx1.sinaimg.cn/large/${picId}.jpg`;
}

/**
 * 榜单/名单类帖子的正文指示词。
 *
 * 这类帖子的关键信息（第几名是谁、多少条、多少比例）几乎都画在配图里，
 * 正文只有一句"榜单如下""详见配图"。命中就把配图 OCR 一遍直接给模型。
 */
const WEIBO_LIST_HINT =
  /榜单|排行|排名|名单|公示|获奖|中奖|如下|前\s*[0-9一二三四五六七八九十]+\s*名|top\s*[0-9]/i;

/**
 * 取一张微博配图。
 *
 * 优先 orj1080（等比缩到 1080 宽）：OCR 够用、体积只有原图三分之一，识别也更快；
 * 拿到占位图（微博对失效/越权图片回几百字节的 GIF）再退回 large 原图。
 */
async function fetchWeiboPicture(picId: string, timeoutMs: number): Promise<Buffer | null> {
  for (const variant of ['orj1080', 'large']) {
    try {
      const res = await fetch(`https://wx1.sinaimg.cn/${variant}/${picId}.jpg`, {
        headers: { 'User-Agent': WEIBO_UA, Referer: 'https://weibo.com/' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 8_000) return buf;
    } catch {
      /* 换下一个尺寸变体 */
    }
  }
  return null;
}

/**
 * 给“信息画在图里”的榜单帖补一次图内文字识别，结果直接拼进正文。
 *
 * 为什么不让模型自己复制图片地址再抓：pic_ids 是 30 多位随机串，实测模型
 * 转写时会把 I/l/1、7/Z 这类形近字符抄错，抓回来是占位图，还白烧几十秒。
 * 由代码取图 + OCR，模型只读文本，这条链路对任何榜单类题目都成立。
 *
 * 选哪条帖子：命中指示词的帖子里取发布时间最新的一条——榜单是按月/按期发布的，
 * 问题问的通常就是最近一期，越新的越可能就是要找的那条。
 */
async function attachListPictureText(posts: WeiboPost[], budgetMs: number): Promise<void> {
  const target = posts
    .filter(p => (p.picIds?.length ?? 0) > 0 && WEIBO_LIST_HINT.test(p.text))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!target?.picIds?.length) return;

  target.picOcrTried = true;
  const startedAt = Date.now();
  for (const picId of target.picIds.slice(0, 2)) {
    const left = budgetMs - (Date.now() - startedAt);
    if (left < 9_000) break;
    const buf = await fetchWeiboPicture(picId, Math.min(left, 12_000));
    if (!buf) continue;
    const r = await ocrImageWithStatus(buf, { timeoutMs: Math.min(left, 15_000) });
    if (r.status === 'ok' && r.text) {
      target.picText = r.text.slice(0, 2_500);
      return;
    }
  }
}

/** 把 OCR 文本缩进后嵌进渲染结果 */
function indentBlock(text: string, prefix = '    '): string {
  return text
    .split('\n')
    .map(line => `${prefix}${line}`)
    .join('\n');
}

/**
 * 把状态 JSON 渲染成给模型读的文本。
 *
 * 关键是别丢图：微博的"互动榜""获奖名单""中奖公示"基本都以图片形式发布，
 * 正文只有一句"详见配图"。所以这里把每张图都写成可再抓的地址，并直接把下一步说清楚。
 */
export function renderWeiboStatus(
  status: Record<string, unknown>,
  opts: { apiUrl?: string; picText?: string; picOcrTried?: boolean } = {},
): string {
  const user = (status.user ?? {}) as Record<string, unknown>;
  const lines: string[] = [
    `微博帖子（账号「${typeof user.screen_name === 'string' ? user.screen_name : '(未知)'}」，发布 ${String(status.created_at ?? '(未知)')}）`,
    '来源：微博公开接口 ajax/statuses/show（网页 HTML 对未登录访客是 JS 空壳，正文和配图只能从接口取）',
    '',
  ];

  const text = String(status.text_raw ?? status.text ?? '').trim();
  lines.push(text ? `正文：${text}` : '正文：（接口没有返回文字）');

  const pics = Array.isArray(status.pic_ids) ? status.pic_ids.map(String) : [];
  if (pics.length) {
    lines.push('', `配图 ${pics.length} 张：`);
    pics.slice(0, 9).forEach((pid, i) => lines.push(`[图片: ${weiboImageUrl(pid)} 说明:微博配图${i + 1}]`));
    lines.push('对上面任意图片地址再调用一次 web_fetch，就会返回图内文字。');
  }
  if (opts.picText) {
    lines.push(
      '',
      '[配图文字识别结果（OCR，可能有个别错字；名次和昵称按这里的原文读）]',
      '榜单图一块通常是这样几行：名次 / 昵称 / 关注按钮 / 简介 / 上月互动数。',
      '昵称是紧跟名次的那一行；写着「简介:」的那行是自我描述，不是昵称；混进来的英文编号、水印、链接也不算答案。',
      indentBlock(opts.picText, ''),
    );
  } else if (opts.picOcrTried) {
    lines.push(
      '',
      '[配图文字识别：代码已经替你对这张图识别过一次，没读出可用文字（艺术字或超时）；同一张图再抓一次也不会更好，别把"去抓图"当成结论]',
    );
  }

  const rt = status.retweeted_status as Record<string, unknown> | undefined;
  if (rt && typeof rt === 'object') {
    const rtUser = (rt.user ?? {}) as Record<string, unknown>;
    const rtText = String(rt.text_raw ?? rt.text ?? '').trim();
    if (rtText) {
      lines.push('', `转发自「${typeof rtUser.screen_name === 'string' ? rtUser.screen_name : '(未知)'}」：${rtText}`);
    }
    const rtPics = Array.isArray(rt.pic_ids) ? rt.pic_ids.map(String) : [];
    rtPics.slice(0, 9).forEach((pid, i) => lines.push(`[图片: ${weiboImageUrl(pid)} 说明:转发配图${i + 1}]`));
  }

  if (status.isLongText === true) {
    lines.push('', '（这是长微博，接口可能只给摘要；需要全文就再抓 longtext 接口，或直接用现有摘要作答）');
  }
  if (opts.apiUrl) lines.push('', `接口：${opts.apiUrl}`);
  return lines.join('\n');
}

let weiboVisitorCache: { cookie: string; expireAt: number } | null = null;

/**
 * 换一份访客 cookie（SUB/SUBP）。
 *
 * 没有它，weibo.com/ajax/* 一律 403；有了它，单条状态接口就能正常返回 JSON。
 * 这是微博对"未登录访客"的正常放行通道，不涉及任何账号凭据。
 */
async function weiboVisitorCookie(timeoutMs: number): Promise<string> {
  const now = Date.now();
  if (weiboVisitorCache && weiboVisitorCache.expireAt > now) return weiboVisitorCache.cookie;

  const fp = encodeURIComponent(JSON.stringify({ os: '1', browser: 'Chrome' }));
  const gen = await fetch(`https://passport.weibo.com/visitor/genvisitor?cb=gen_callback&fp=${fp}`, {
    headers: { 'User-Agent': WEIBO_UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const genBody = await gen.text();
  const tid = /"tid":"([^"]+)"/.exec(genBody)?.[1];
  if (!tid) return '';

  const res = await fetch(
    `https://passport.weibo.com/visitor/visitor?a=incarnate&t=${encodeURIComponent(tid)}&w=2&c=095&gc=&cb=cross_domain&from=weibo&_rand=${Math.random()}`,
    { headers: { 'User-Agent': WEIBO_UA }, signal: AbortSignal.timeout(timeoutMs) },
  );

  const setCookies =
    typeof (res.headers as { getSetCookie?: () => string[] }).getSetCookie === 'function'
      ? (res.headers as { getSetCookie: () => string[] }).getSetCookie()
      : [];
  let cookie = setCookies
    .map(c => c.split(';')[0])
    .filter(p => /^(SUB|SUBP)=/.test(p))
    .join('; ');

  if (!cookie) {
    // 有的节点只在响应体里回 sub/subp
    const body = await res.text();
    const sub = /"sub":"([^"]+)"/.exec(body)?.[1];
    const subp = /"subp":"([^"]+)"/.exec(body)?.[1];
    if (sub) cookie = `SUB=${sub}` + (subp ? `; SUBP=${subp}` : '');
  }

  if (!cookie) return '';
  weiboVisitorCache = { cookie, expireAt: now + 30 * 60_000 };
  return cookie;
}

/** 微博单条状态适配器：页面抓不动时改走公开接口，连配图地址一起还给模型 */
export function createWeiboStatusAdapter(): SiteAdapter {
  return {
    id: 'weibo-status',

    match(url: URL): boolean {
      return weiboStatusId(url.toString()) !== null;
    },

    async read(url: URL, opts: { timeoutMs: number }): Promise<WebFetchResult | null> {
      const id = weiboStatusId(url.toString());
      if (!id) return null;

      const cookie = weiboEnvCookie() || (await weiboVisitorCookie(opts.timeoutMs));
      if (!cookie) return null;

      const apiUrl = `https://weibo.com/ajax/statuses/show?id=${encodeURIComponent(id)}`;
      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': WEIBO_UA,
          Accept: 'application/json, text/plain, */*',
          Referer: 'https://weibo.com/',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Cookie: cookie,
        },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      if (!res.ok) return null;

      const body = (await res.text()).slice(0, 300_000);
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return null;
      }
      // 失败响应形如 {"ok":0,"message":"该微博不存在"}，或压根没有正文
      if (json.ok === 0) return null;
      if (typeof json.text_raw !== 'string' && typeof json.text !== 'string') return null;

      // 榜单类帖子的答案在配图里：这里顺手 OCR 一次，让模型直接读到文字
      const probe: WeiboPost = {
        createdAt: weiboDate(json.created_at),
        mid: id,
        text: String(json.text_raw ?? json.text ?? ''),
        pics: (Array.isArray(json.pic_ids) ? json.pic_ids : []).map(p => weiboImageUrl(String(p))),
        picIds: (Array.isArray(json.pic_ids) ? json.pic_ids : []).map(String),
      };
      await attachListPictureText([probe], WEIBO_OCR_BUDGET_MS);

      return {
        url: url.toString(),
        finalUrl: apiUrl,
        status: res.status,
        contentType: 'application/json',
        title: `微博 ${String((json.user as Record<string, unknown> | undefined)?.screen_name ?? id)}`,
        content: renderWeiboStatus(json, { apiUrl, picText: probe.picText, picOcrTried: probe.picOcrTried }),
        truncated: body.length >= 300_000,
        bytes: body.length,
      };
    },
  };
}

// ============ 微博账号时间线 ============

/**
 * 可选登录态：从环境变量读，没配置就退回访客 cookie。
 *
 * 为什么需要：单条帖子接口访客能读，但账号时间线（mymblog）对访客一律 403。
 * 实测同一台机器、同一天：不登录 403，带登录态 200 且返回 253KB。
 * 题目问「某账号某月榜单」时，没有时间线就根本定位不到那条帖子 ——
 * 这不是"换个说法搜一下"能解决的，站内搜索也对访客关了门。
 *
 * 只认带 SUB 的完整登录态：只有 SUBP 的半截 cookie 会让服务端判成
 * "会话不完整"，连原本能读的单条帖子都会变成 302 跳登录页。
 */
function weiboEnvCookie(): string {
  const raw = (process.env.WEIBO_COOKIE ?? '').trim();
  if (!raw) return '';
  return /(?:^|;\s*)SUB=/.test(raw) ? raw : '';
}

/**
 * 账号主页目标：从 URL 里取 uid 或昵称。
 *
 * 认这几种（模型实际会构造出来的形态）：
 *   - weibo.com/u/<uid>、weibo.com/<uid>、m.weibo.cn/u/<uid>
 *   - weibo.com/n/<昵称>（昵称主页，服务端 302 到 /u/<uid>）
 *   - weibo.com/ajax/statuses/mymblog?uid=<uid>（模型直接猜接口时也认）
 * 单条帖子（/detail/<id>、/<uid>/<id>）不是主页，返回 null。
 */
export function weiboProfileTarget(rawUrl: string): { uid?: string; name?: string; page?: number } | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)weibo\.(com|cn)$/i.test(u.hostname)) return null;

  // 显式给了 page 就从那一页开始翻：模型据此往更早的月份继续挖
  const pageNo = Number(u.searchParams.get('page') ?? '');
  const page = Number.isFinite(pageNo) && pageNo >= 1 && pageNo <= 60 ? Math.floor(pageNo) : undefined;

  if (/\/ajax\/statuses\/mymblog$/i.test(u.pathname)) {
    const uid = u.searchParams.get('uid') ?? '';
    return /^\d{5,}$/.test(uid) ? { uid, page } : null;
  }

  const byUid = u.pathname.match(/^\/(?:u\/)?(\d{5,})\/?$/);
  if (byUid) return { uid: byUid[1], page };

  const byName = u.pathname.match(/^\/n\/([^/]+)\/?$/);
  if (byName) {
    try {
      return { name: decodeURIComponent(byName[1]), page };
    } catch {
      return { name: byName[1], page };
    }
  }
  return null;
}

const WEIBO_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 微博的 "Tue Dec 01 17:30:00 +0800 2026" → "2026-12-01 17:30"；认不出来就原样返回 */
export function weiboDate(raw: unknown): string {
  const s = String(raw ?? '').trim();
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}:\d{2}):\d{2}\s+\+\d{4}\s+(\d{4})$/.exec(s);
  if (!m) return s || '(未知)';
  const mi = WEIBO_MONTHS.indexOf(m[1]);
  if (mi < 0) return s;
  const p = (n: string) => n.padStart(2, '0');
  return `${m[4]}-${p(String(mi + 1))}-${p(m[2])} ${m[3]}`;
}

export interface WeiboPost {
  createdAt: string;
  mid: string;
  text: string;
  pics: string[];
  /** 原始 pic_ids：代码据此取图做 OCR，不需要模型转写长随机串 */
  picIds?: string[];
  /** 榜首/名单类帖子的配图 OCR 结果，渲染时直接给模型读 */
  picText?: string;
  /** 已经替模型试过一次配图 OCR（成功或失败），避免模型对着同一张图反复抓 */
  picOcrTried?: boolean;
}

/**
 * 把时间线渲染成给模型读的文本。
 *
 * 每条都带日期、mid、正文和配图地址：榜单类内容只在图里，
 * 所以图片地址必须原样给出，模型才能接着抓图做文字识别。
 */
export function renderWeiboTimeline(
  posts: WeiboPost[],
  opts: { uid: string; name?: string; apiUrl?: string; startPage?: number },
): string {
  const label = opts.name ? `「${opts.name}」` : '';
  const startPage = opts.startPage ?? 1;
  const lines = [
    `微博账号${label}（uid ${opts.uid}）的公开时间线，按发布时间从新到旧`,
    '来源：微博公开接口 ajax/statuses/mymblog（需要登录态；访客访问该接口一律 403，页面 HTML 只是 JS 空壳）',
  ];
  if (!posts.length) {
    lines.push('（接口没有返回任何帖子）');
    return lines.join('\n');
  }
  lines.push(`本页共 ${posts.length} 条（从第 ${startPage} 页起），最旧一条发布于 ${posts[posts.length - 1].createdAt}`, '');
  for (const p of posts) {
    lines.push(`${p.createdAt} · mid=${p.mid}`);
    if (p.text) lines.push(`  正文：${p.text.slice(0, 220)}`);
    p.pics.slice(0, 9).forEach((url, i) => lines.push(`  [图片: ${url} 说明:配图${i + 1}]`));
    if (p.picText) {
      lines.push('  [配图文字识别结果（OCR，可能有个别错字；名次和昵称按这里的原文读）]');
      lines.push(
        '  榜单图一块通常是这样几行：名次 / 昵称 / 关注按钮 / 简介 / 上月互动数。',
        '  昵称是紧跟名次的那一行；写着「简介:」的那行是自我描述，不是昵称；混进来的英文编号、水印、链接也不算答案。',
      );
      lines.push(indentBlock(p.picText));
    } else if (p.picOcrTried) {
      lines.push(
        '  [配图文字识别：代码已经替你对这张图识别过一次，没读出可用文字（艺术字或超时）；同一张图再抓一次也不会更好，别把"去抓图"当成结论，用已有信息作答]',
      );
    }
    lines.push('');
  }
  const hasOcr = posts.some(p => p.picText);
  const ocrTried = posts.some(p => p.picOcrTried);
  if (hasOcr) {
    lines.push('提示：标了「配图文字识别结果」的那条帖子，榜单名次与人名就在那段文字里，直接读它作答，不用再抓图；');
  } else if (ocrTried) {
    lines.push(
      '提示：榜单配图的文字识别已经由程序替你做过了，没读出可用文字。不要再抓同一张图，用正文已有的信息作答，或直接说明查不到；',
    );
  } else {
    lines.push(
      '提示：榜单/名单/中奖公示这类内容基本只写在配图里，对配图地址再调用一次 web_fetch 就能拿到图内文字；图片地址里的字母数字串必须整段原样复制，改一个字符就会抓到占位图；',
    );
  }
  lines.push(
    `要找更早的帖子，把 page 加一继续抓（当前已到第 ${startPage} 页，下一抓 page=${startPage + 1}），直到覆盖题目要的月份为止。`,
  );
  if (opts.apiUrl) lines.push(`接口：${opts.apiUrl}`);
  return lines.join('\n').trim();
}

/** 昵称 → uid：先试昵称主页的 302，再从站内搜索结果里找 uid 与昵称同现的位置 */
async function resolveWeiboAccount(
  name: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ uid: string } | null> {
  try {
    const r = await fetch(`https://weibo.com/n/${encodeURIComponent(name)}`, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const loc = r.headers.get('location') ?? '';
    const m = /\/u\/(\d{5,})/.exec(loc) ?? /\/(?:u\/)?(\d{5,})(?:[/?#]|$)/.exec(loc);
    if (m) return { uid: m[1] };
  } catch {
    /* 302 拿不到就换搜索页 */
  }

  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // 帖子搜索比用户搜索靠谱：用户搜索页对「Latin+中文」这种昵称经常分词分歪、
  // 返回一堆无关用户；而帖子结果卡片里作者一定写成 name=<昵称>&uid=<uid>。
  try {
    const r = await fetch(`https://s.weibo.com/weibo?q=${encodeURIComponent(name)}`, {
      headers: { ...headers, Referer: 'https://s.weibo.com/' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.ok) {
      const html = (await r.text()).slice(0, 600_000);
      const m =
        new RegExp(`name=${esc}&uid=(\\d{5,})`).exec(html) ??
        new RegExp(`uid=(\\d{5,})&name=${esc}`).exec(html);
      if (m) return { uid: m[1] };
    }
  } catch {
    /* 继续退到用户搜索 */
  }

  try {
    const r = await fetch(`https://s.weibo.com/user?q=${encodeURIComponent(name)}`, {
      headers: { ...headers, Referer: 'https://s.weibo.com/' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const html = (await r.text()).slice(0, 400_000);
    // 结果卡片里 uid 与昵称写在同一个链接上；取附近出现昵称的那个 uid
    for (const m of html.matchAll(/uid=(\d{5,})/g)) {
      const at = m.index ?? 0;
      const around = html.slice(Math.max(0, at - 260), at + 260);
      if (around.includes(name)) return { uid: m[1] };
    }
  } catch {
    /* 搜索页也不通就只能放弃 */
  }
  return null;
}

/** 时间线一次最多翻几页 / 总预算：翻太多页会把整题时间吃光 */
const WEIBO_PROFILE_PAGES = 4;
const WEIBO_PROFILE_BUDGET_MS = 15_000;
/** 榜单帖配图 OCR 的预算：单张 1080 宽图实测 10~15s，留够一次就够 */
const WEIBO_OCR_BUDGET_MS = 12_000;

/** 微博账号主页适配器：主页 HTML 是空壳，改走时间线接口并把配图地址一起还给模型 */
export function createWeiboProfileAdapter(): SiteAdapter {
  return {
    id: 'weibo-profile',

    match(url: URL): boolean {
      return weiboProfileTarget(url.toString()) !== null;
    },

    async read(url: URL, opts: { timeoutMs: number }): Promise<WebFetchResult | null> {
      const target = weiboProfileTarget(url.toString());
      if (!target) return null;

      const cookie = weiboEnvCookie() || (await weiboVisitorCookie(Math.min(opts.timeoutMs, 8_000)));
      if (!cookie) return null;

      const deadline = Date.now() + Math.min(opts.timeoutMs, WEIBO_PROFILE_BUDGET_MS);
      const headers: Record<string, string> = {
        'User-Agent': WEIBO_UA,
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://weibo.com/',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Cookie: cookie,
      };

      let uid = target.uid ?? '';
      let name = '';
      if (!uid && target.name) {
        const left = deadline - Date.now();
        if (left < 2_000) return null;
        const hit = await resolveWeiboAccount(target.name, headers, Math.min(left, 6_000));
        if (!hit) return null;
        uid = hit.uid;
        name = target.name;
      }

      const posts: WeiboPost[] = [];
      let lastApi = '';
      let bytes = 0;
      let ocrSettled = false;
      const startPage = target.page ?? 1;
      for (let page = startPage; page < startPage + WEIBO_PROFILE_PAGES; page += 1) {
        const left = deadline - Date.now();
        if (left < 1_500) break;
        const apiUrl = `https://weibo.com/ajax/statuses/mymblog?uid=${encodeURIComponent(uid)}&page=${page}&feature=0`;
        lastApi = apiUrl;
        let data: Record<string, unknown> | null = null;
        try {
          const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(Math.min(left, 8_000)) });
          if (!res.ok) break;
          const body = await res.text();
          bytes += body.length;
          const json = JSON.parse(body) as Record<string, unknown>;
          data = (json.data ?? null) as Record<string, unknown> | null;
        } catch {
          break;
        }
        const list = Array.isArray(data?.list) ? (data?.list as Array<Record<string, unknown>>) : [];
        if (!list.length) break;
        for (const it of list) {
          const user = (it.user ?? {}) as Record<string, unknown>;
          if (!name && typeof user.screen_name === 'string') name = user.screen_name;
          const picIds = Array.isArray(it.pic_ids) ? it.pic_ids.map(String) : [];
          posts.push({
            createdAt: weiboDate(it.created_at),
            mid: String(it.mid ?? it.id ?? ''),
            text: String(it.text_raw ?? it.text ?? '')
              .replace(/<[^>]+>/g, '')
              .replace(/\s+/g, ' ')
              .trim(),
            pics: picIds.map(pid => weiboImageUrl(pid)),
            picIds,
          });
        }

        // 第一页抓到榜单帖就地识别，别等翻完 4 页——翻页慢的时候 OCR 会被挤掉
        if (!ocrSettled) {
          await attachListPictureText(posts, WEIBO_OCR_BUDGET_MS);
          if (posts.some(p => p.picText || p.picOcrTried)) ocrSettled = true;
        }
      }

      if (!posts.length) return null;

      // 前面几页都没有榜单帖时，翻完再补一次（有图但正文不像榜单的情况留个兜底）
      if (!ocrSettled) await attachListPictureText(posts, WEIBO_OCR_BUDGET_MS);

      return {
        url: url.toString(),
        finalUrl: lastApi,
        status: 200,
        contentType: 'application/json',
        title: `微博账号 ${name || uid}`,
        content: renderWeiboTimeline(posts, { uid, name: name || undefined, apiUrl: lastApi, startPage }),
        truncated: bytes >= 300_000,
        bytes,
      };
    },
  };
}