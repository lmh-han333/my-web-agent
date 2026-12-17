import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ZHIHU_COUNT_FIELDS,
  createZhihuMemberAdapter,
  renderWeiboStatus,
  renderZhihuMember,
  shanghaiNow,
  weiboImageUrl,
  weiboStatusId,
  zhihuMemberToken,
} from '../src/web/site-adapters.js';

test('weiboStatusId: 认出搜索结果里的状态链接', () => {
  assert.equal(weiboStatusId('https://weibo.com/2/detail/5376109107480845'), '5376109107480845');
  assert.equal(weiboStatusId('https://weibo.com/detail/5376109107480845'), '5376109107480845');
  assert.equal(weiboStatusId('https://weibo.com/5999816956/O5h4XbYqA'), 'O5h4XbYqA');
  assert.equal(weiboStatusId('https://m.weibo.cn/detail/5376109107480845'), '5376109107480845');
  assert.equal(weiboStatusId('https://m.weibo.cn/status/O5h4XbYqA'), 'O5h4XbYqA');
  // 模型常自己猜接口地址，认出来才能替它补 cookie
  assert.equal(weiboStatusId('https://m.weibo.cn/api/statuses/show?id=5339379767445197'), '5339379767445197');
  assert.equal(weiboStatusId('https://weibo.com/ajax/statuses/show?id=5339379767445197'), '5339379767445197');
});

test('weiboStatusId: 主页与无关链接返回 null', () => {
  assert.equal(weiboStatusId('https://weibo.com/u/5999816956'), null);
  assert.equal(weiboStatusId('https://weibo.com/n/BLE%E6%AF%94%E4%B9%90'), null);
  assert.equal(weiboStatusId('https://weibo.com/'), null);
  assert.equal(weiboStatusId('https://s.weibo.com/weibo?q=%23%E6%A6%9C%E5%8D%95%23'), null);
  assert.equal(weiboStatusId('https://weibo.com.evil.test/detail/123456789'), null);
  assert.equal(weiboStatusId('not a url'), null);
});

test('renderWeiboStatus: 正文与配图都交出来，并点明下一步抓图', () => {
  const out = renderWeiboStatus({
    created_at: 'Mon Oct 02 12:00:00 +0800 2026',
    text_raw: '2026年9月互动榜来啦，名次见配图。',
    user: { screen_name: '某某官方' },
    pic_ids: ['006abc', '006def'],
  });

  assert.match(out, /某某官方/);
  assert.match(out, /2026年9月互动榜/);
  assert.match(out, new RegExp(weiboImageUrl('006abc').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(out, /再调用一次 web_fetch/, '必须提示对图片地址再抓一次');
  assert.equal((out.match(/\[图片:/g) ?? []).length, 2);
});

test('renderWeiboStatus: 转发内容与长微博提示', () => {
  const out = renderWeiboStatus({
    text_raw: '转发微博',
    user: { screen_name: 'A' },
    isLongText: true,
    retweeted_status: { text_raw: '榜单正文在配图里', user: { screen_name: 'B' }, pic_ids: ['007xyz'] },
  });
  assert.match(out, /转发自「B」/);
  assert.match(out, /007xyz/);
  assert.match(out, /长微博/);
});

test('zhihuMemberToken: 识别用户主页并取出 token', () => {
  assert.equal(zhihuMemberToken('https://www.zhihu.com/people/marrymea'), 'marrymea');
  assert.equal(zhihuMemberToken('https://www.zhihu.com/people/marrymea/'), 'marrymea');
  assert.equal(zhihuMemberToken('https://www.zhihu.com/people/marrymea?utm=1'), 'marrymea');
  assert.equal(zhihuMemberToken('https://zhihu.com/people/eb67c87bde5ed3b991f942e7d4b81838'), 'eb67c87bde5ed3b991f942e7d4b81838');
  assert.equal(zhihuMemberToken('https://www.zhihu.com/org/some-org'), 'some-org');
  // 模型有时会直接猜接口路径
  assert.equal(zhihuMemberToken('https://www.zhihu.com/api/v4/members/MarryMea'), 'MarryMea');
  assert.equal(zhihuMemberToken('https://www.zhihu.com/api/v4/members/MarryMea?include=answer_count'), 'MarryMea');
  // 中文 token 需要解码
  assert.equal(zhihuMemberToken('https://www.zhihu.com/people/%E5%BC%A0%E4%B8%89'), '张三');
});

test('zhihuMemberToken: 非用户主页返回 null', () => {
  assert.equal(zhihuMemberToken('https://www.zhihu.com/question/123'), null);
  assert.equal(zhihuMemberToken('https://www.zhihu.com/people/'), null);
  assert.equal(zhihuMemberToken('https://www.zhihu.com/people/marrymea/answers'), null);
  assert.equal(zhihuMemberToken('https://example.com/people/marrymea'), null);
  assert.equal(zhihuMemberToken('https://zhihu.com.evil.test/people/x'), null);
  assert.equal(zhihuMemberToken('not a url'), null);
});

test('adapter.match 与 token 解析保持一致', () => {
  const a = createZhihuMemberAdapter();
  assert.equal(a.match(new URL('https://www.zhihu.com/people/marrymea')), true);
  assert.equal(a.match(new URL('https://www.zhihu.com/question/1')), false);
});

test('renderZhihuMember: 渲染计数字段与口径提示', () => {
  const text = renderZhihuMember(
    { name: '赵泠', url_token: 'MarryMea', headline: '  用理性拆解问题  ', answer_count: 21526, follower_count: 900000 },
    { apiUrl: 'https://www.zhihu.com/api/v4/members/marrymea', now: new Date('2026-12-14T13:50:00Z') },
  );

  assert.match(text, /赵泠/);
  assert.match(text, /MarryMea/);
  assert.match(text, /回答数：21526/);
  assert.match(text, /关注者数：900000/);
  // 没给 articles_count 就不该编一个出来
  assert.ok(!text.includes('文章数'));
  assert.match(text, /抓取时刻：2026-12-14 21:50/);
  assert.match(text, /实时值/);
});

test('renderZhihuMember: 没有计数字段时明确说明', () => {
  const text = renderZhihuMember({ name: '某人' });
  assert.match(text, /没有返回任何计数字段/);
});

test('shanghaiNow: 固定为 UTC+8 显示', () => {
  assert.equal(shanghaiNow(new Date('2026-12-14T16:05:00Z')), '2026-12-15 00:05');
});

test('字段表包含核心计数项', () => {
  assert.ok('answer_count' in ZHIHU_COUNT_FIELDS);
  assert.equal(ZHIHU_COUNT_FIELDS.answer_count, '回答数');
});