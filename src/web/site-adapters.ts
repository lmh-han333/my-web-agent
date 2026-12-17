import { fetch } from 'undici';
import type { SiteAdapter, WebFetchResult } from './types.js';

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

      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': MOBILE_UA,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Referer: `https://www.zhihu.com/people/${encodeURIComponent(token)}`,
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

      return {
        url: url.toString(),
        finalUrl: apiUrl,
        status: res.status,
        contentType: 'application/json',
        title: `知乎用户 ${String(json.name)}`,
        content: renderZhihuMember(json, { apiUrl }),
        truncated: body.length >= 200_000,
        bytes: body.length,
      };
    },
  };
}

/** 当前内置的适配器列表 */
export function defaultSiteAdapters(): SiteAdapter[] {
  return [createZhihuMemberAdapter()];
}