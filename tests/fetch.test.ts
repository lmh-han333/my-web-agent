import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createHttpFetchProvider, describeOcr, findWindows, refererFor, sessionCookieFor } from '../src/web/providers/http-fetch.js';

/** 本地起一个 http 服务，覆盖 utf-8 / gbk / 二进制 / 重定向 四种情况 */
async function startServer(): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';

    if (url.startsWith('/html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><head><title>测试页 &amp; 标题</title></head>
        <body><script>var x=1</script><h1>正文标题</h1><p>这是第一段。</p><p>这是第二段。</p></body></html>`);
      return;
    }

    if (url.startsWith('/gbk')) {
      // "中文" 的 GBK 编码
      const body = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
      res.end(body);
      return;
    }

    if (url.startsWith('/binary')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }

    if (url.startsWith('/blob')) {
      // 非图片的二进制：PDF、压缩包之类，没有可读文本也没有可识别文字
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(Buffer.from([0x25, 0x50, 0x44, 0x46]));
      return;
    }

    if (url.startsWith('/long')) {
      // 长文：前后各铺一大段填充，模拟"答案埋在 4 万字处"的博文
      const filler = '这一段是完全无关的填充内容。'.repeat(300);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<html><head><title>长文</title></head><body><p>${filler}</p>` +
          `<p>the broad filter favors recall (3% of tokens) at the cost of benign docs.</p>` +
          `<p>${filler}</p></body></html>`,
      );
      return;
    }

    if (url.startsWith('/redirect')) {
      res.writeHead(302, { Location: '/html' });
      res.end();
      return;
    }

    res.writeHead(404).end('nope');
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test('http-fetch：提取标题与正文，去掉脚本', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/html` });
  assert.equal(r.status, 200);
  assert.match(r.title ?? '', /测试页 & 标题/);
  assert.match(r.content, /正文标题/);
  assert.doesNotMatch(r.content, /var x=1/);
});

test('http-fetch：按 gbk 正确解码中文', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/gbk` });
  assert.equal(r.content.trim(), '中文');
});

test('http-fetch：图片走 OCR，识别不出文字时明确说明而不是塞二进制', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  // 4 字节的假 PNG：OCR 读不出内容，但必须告诉模型"这是图片、没读出字"，
  // 不能把二进制当正文，也不能让模型以为页面是空的
  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/binary` });
  assert.match(r.content, /图片/);
  assert.equal(r.bytes, 4);
});

test('http-fetch：OCR 的四种结局给出可区分的提示', () => {
  const base = (status: 'ok' | 'empty' | 'timeout' | 'budget' | 'unavailable', text = '', elapsedMs = 0) =>
    describeOcr({ status, text, elapsedMs, cached: false }, 1024, 'image/png');

  // 识别成功：给出正文，并提醒形近字/数字容易错
  const ok = base('ok', '1 张三 999\n2 李四 888');
  assert.match(ok, /图片文字识别结果/);
  assert.match(ok, /张三/);
  assert.match(ok, /认错/);

  // 超时和「读不出字」必须是两句不同的话：前者值得重抓一次，后者再抓也没用
  const timeout = base('timeout', '', 30_000);
  assert.match(timeout, /OCR 未在 30s 内读完/);
  assert.match(timeout, /最多再试一次/);

  const empty = base('empty');
  assert.match(empty, /未识别出文字/);
  assert.doesNotMatch(empty, /再试一次/);

  // 预算是整题的，耗尽后明确要求改用文字来源
  assert.match(base('budget'), /OCR 时间已用完/);
  assert.match(base('unavailable'), /未启用 OCR/);
});

test('http-fetch：非图片二进制直接跳过', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/blob` });
  assert.match(r.content, /非文本内容/);
  assert.equal(r.bytes, 0);
});

test('http-fetch：跟随 302 重定向并记录最终 URL', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/redirect` });
  assert.equal(r.finalUrl, `${srv.base}/html`);
  assert.match(r.content, /正文标题/);
});

test('http-fetch：超长正文会被截断，但保留结尾片段', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/html`, maxChars: 5 });
  assert.equal(r.truncated, true);
  // 头尾都留：开头 maxChars-tail，结尾 tail（题目要的"更新时间/更新日志"常在页面靠后）
  assert.ok(r.content.includes('省略'), '中间要有省略标记，模型才知道是截断不是缺失');
  assert.ok(r.content.length > 5, '结尾片段也要带出来');
});

test('findWindows：长文按关键词取命中处上下文', () => {  const filler = '无关内容。'.repeat(400);
  const text = `${filler}the broad filter favors recall (3% of tokens), removing benign docs.${filler}`;

  const r = findWindows(text, 'broad filter', { window: 100 });
  assert.ok(r, '整串命中要能取到');
  assert.equal(r.hits, 1);
  assert.match(r.windows[0], /3% of tokens/);
  assert.ok(r.windows[0].length < text.length, '只回片段，不回整页');

  // 整串找不到时退化成逐词，避免模型因为空格/大小写差异被判「页面没有」
  const loose = findWindows(text, 'Broad Filter recall');
  assert.ok(loose && loose.hits >= 1);

  assert.equal(findWindows(text, '完全不存在的东西'), null);
  assert.equal(findWindows(text, ''), null);
});

test('http-fetch：find 命中时只回上下文，未命中时明确说没命中', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const hit = await createHttpFetchProvider().fetch({ url: `${srv.base}/long`, find: 'broad filter' });
  assert.match(hit.content, /命中 1 处/);
  assert.match(hit.content, /3% of tokens/);
  assert.ok(hit.content.length < 1_600, `只回命中处上下文，别把长文整页塞回来（实际 ${hit.content.length} 字）`);

  const miss = await createHttpFetchProvider().fetch({ url: `${srv.base}/long`, find: '不存在的词' });
  assert.match(miss.content, /全文未命中/);
  assert.match(miss.content, /填充内容/, '未命中时仍给开头，让模型自己判断页面对不对');
});

test('http-fetch：非 2xx 直接报错', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  await assert.rejects(() => createHttpFetchProvider().fetch({ url: `${srv.base}/missing` }), /HTTP 404/);
});

test('http-fetch：图床防盗链按域名补 Referer，普通站点不受影响', () => {
  // 不带 Referer 的图床一律 403，带上站点首页就是正常图片
  assert.deepEqual(refererFor('https://wx1.sinaimg.cn/large/006abc.jpg'), { Referer: 'https://weibo.com/' });
  assert.deepEqual(refererFor('https://wx4.sinaimg.cn/orj360/006abc.jpg'), { Referer: 'https://weibo.com/' });
  assert.deepEqual(refererFor('https://pic1.zhimg.com/v2-abc.jpg'), { Referer: 'https://www.zhihu.com/' });
  assert.deepEqual(refererFor('https://p3-sign.douyinpic.com/abc.jpg'), { Referer: 'https://www.douyin.com/' });

  // 普通网页、以及想冒充的域名都不加
  assert.deepEqual(refererFor('https://www.zhanjiang.gov.cn/zwgk/gsgg/index.html'), {});
  assert.deepEqual(refererFor('https://example.com/a.jpg'), {});
  assert.deepEqual(refererFor('https://sinaimg.cn.evil.test/a.jpg'), {});
  assert.deepEqual(refererFor('not a url'), {});
});

test('sessionCookieFor：只有配了环境变量才带 cookie，缺省完全不变', () => {
  const KEY = 'WEIBO_COOKIE';
  const old = process.env[KEY];
  try {
    delete process.env[KEY];
    // 没配置：任何站点都不加 cookie，抓取行为和原来一致
    assert.deepEqual(sessionCookieFor('https://weibo.com/ajax/statuses/mymblog?uid=1'), {});
    assert.deepEqual(sessionCookieFor('https://s.weibo.com/weibo?q=x'), {});

    process.env[KEY] = 'SUB=_2AkMtest; SUBP=0033WrSXtest';
    assert.deepEqual(sessionCookieFor('https://weibo.com/ajax/statuses/mymblog?uid=1'), {
      Cookie: 'SUB=_2AkMtest; SUBP=0033WrSXtest',
    });
    // 只对微博系生效，别的站点不沾
    assert.deepEqual(sessionCookieFor('https://www.zhanjiang.gov.cn/x.html'), {});

    // 配置写坏（不是 k=v）宁可不发，也不要发畸形头
    process.env[KEY] = 'garbage-without-equals';
    assert.deepEqual(sessionCookieFor('https://weibo.com/x'), {});
  } finally {
    if (old == null) delete process.env[KEY];
    else process.env[KEY] = old;
  }
});