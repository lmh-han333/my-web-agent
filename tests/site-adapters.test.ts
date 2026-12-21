import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ZHIHU_COUNT_FIELDS,
  createWeiboProfileAdapter,
  createZhihuMemberAdapter,
  renderWeiboStatus,
  renderWeiboTimeline,
  renderZhihuMember,
  renderZhihuTopAnswers,
  shanghaiNow,
  topicsFromQuestionHtml,
  weiboDate,
  weiboImageUrl,
  weiboProfileTarget,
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

test('weiboProfileTarget: 认出账号主页的各种写法', () => {
  assert.equal(weiboProfileTarget('https://weibo.com/u/7398784815')?.uid, '7398784815');
  assert.equal(weiboProfileTarget('https://weibo.com/7398784815')?.uid, '7398784815');
  assert.equal(weiboProfileTarget('https://m.weibo.cn/u/7398784815')?.uid, '7398784815');
  // 模型会直接猜接口地址
  assert.equal(weiboProfileTarget('https://weibo.com/ajax/statuses/mymblog?uid=7398784815&page=1')?.uid, '7398784815');
  // 昵称主页需要解码
  assert.equal(
    weiboProfileTarget('https://weibo.com/n/%E7%8E%8B%E8%80%85%E4%B8%96%E7%95%8C%E5%8C%85%E6%89%93%E5%90%AC')?.name,
    '王者世界包打听',
  );
});

test('weiboProfileTarget: page 参数决定从第几页开始翻', () => {
  // 不写 page 就是第 1 页
  assert.equal(weiboProfileTarget('https://weibo.com/u/7398784815')?.page, undefined);
  assert.equal(weiboProfileTarget('https://weibo.com/ajax/statuses/mymblog?uid=7398784815&page=5')?.page, 5);
  // 离谱的 page 直接忽略，别让模型把请求打到第 9999 页
  assert.equal(weiboProfileTarget('https://weibo.com/ajax/statuses/mymblog?uid=7398784815&page=9999')?.page, undefined);
  assert.equal(weiboProfileTarget('https://weibo.com/ajax/statuses/mymblog?uid=7398784815&page=0')?.page, undefined);
});

test('weiboProfileTarget: 单条帖子与别的站点返回 null', () => {
  assert.equal(weiboProfileTarget('https://weibo.com/2/detail/5376109107480845'), null);
  assert.equal(weiboProfileTarget('https://weibo.com/7398784815/O5h4XbYqA'), null);
  assert.equal(weiboProfileTarget('https://www.zhihu.com/people/someone'), null);
  assert.equal(weiboProfileTarget('not-a-url'), null);
});

test('weiboDate: 微博时间串转成 YYYY-MM-DD HH:mm', () => {
  assert.equal(weiboDate('Tue Dec 01 17:30:00 +0800 2026'), '2026-12-01 17:30');
  assert.equal(weiboDate('Sat Dec 05 10:00:00 +0800 2026'), '2026-12-05 10:00');
  // 认不出来不要瞎猜
  assert.equal(weiboDate('昨天'), '昨天');
  assert.equal(weiboDate(undefined), '(未知)');
});

test('renderWeiboTimeline: 日期、mid、配图地址都要给到模型', () => {
  const text = renderWeiboTimeline(
    [
      {
        createdAt: '2026-12-01 17:30',
        mid: '5371368045548039',
        text: '11月互动榜单来咯~',
        pics: [weiboImageUrl('0084IxUXly1ijlfivy7c4j30u01hctrx')],
      },
      { createdAt: '2026-11-25 10:00', mid: '5370000000000000', text: '日常', pics: [] },
    ],
    { uid: '7398784815', name: '王者世界包打听' },
  );
  assert.match(text, /王者世界包打听/);
  assert.match(text, /2026-12-01 17:30 · mid=5371368045548039/);
  assert.match(text, /wx1\.sinaimg\.cn\/large\/0084IxUXly1ijlfivy7c4j30u01hctrx\.jpg/);
  // 最旧一条要说清楚，模型据此决定还要不要翻页
  assert.match(text, /最旧一条发布于 2026-11-25 10:00/);
  assert.match(text, /page=2/);
});

test('renderWeiboTimeline: 空时间线要明说，不能装作有内容', () => {
  const text = renderWeiboTimeline([], { uid: '1' });
  assert.match(text, /没有返回任何帖子/);
});

test('weibo-profile 适配器只认主页，不抢单条帖子的活', () => {  const a = createWeiboProfileAdapter();
  assert.equal(a.id, 'weibo-profile');
  assert.equal(a.match(new URL('https://weibo.com/u/7398784815')), true);
  assert.equal(a.match(new URL('https://weibo.com/7398784815')), true);
  assert.equal(a.match(new URL('https://weibo.com/2/detail/5376109107480845')), false);
  assert.equal(a.match(new URL('https://www.zhihu.com/people/x')), false);
});

test('topicsFromQuestionHtml: 从问题页抠话题名', () => {
  const html =
    '<script>"topics":[{"id":"1","name":"商业模式","type":"topic"},{"id":"2","name":"胖东来超市"},' +
    '{"id":"1","name":"商业模式"}],"other":[{"name":"不该被读到的"}]</script>';
  assert.deepEqual(topicsFromQuestionHtml(html), ['商业模式', '胖东来超市']);
  assert.deepEqual(topicsFromQuestionHtml('<html>没有 topics</html>'), []);
});

test('renderZhihuTopAnswers: 高赞回答要带话题，并说明排序来源', () => {
  const text = renderZhihuTopAnswers(
    [
      { title: '胖东来的模式为什么难以复制？', qid: '2039483929061741736', topics: ['商业模式', '胖东来超市'] },
      { title: '如何评价豫东战役（1948）?', qid: '652524653', created: 1600000000 },
    ],
    { token: 'wang-wu-di-70-48' },
  );
  assert.match(text, /按赞同数从高到低/);
  assert.match(text, /sort_by=voteups/);
  assert.match(text, /1\. 胖东来的模式为什么难以复制？/);
  assert.match(text, /该问题的话题标签：商业模式、胖东来超市/);
  assert.match(text, /该问题的话题标签：未取到/);
  // 一条都没有时不要产出空壳段落
  assert.equal(renderZhihuTopAnswers([], { token: 'x' }), '');
});