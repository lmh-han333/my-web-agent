import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ZHIHU_COUNT_FIELDS,
  createZhihuMemberAdapter,
  renderZhihuMember,
  shanghaiNow,
  zhihuMemberToken,
} from '../src/web/site-adapters.js';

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