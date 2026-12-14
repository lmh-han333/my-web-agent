import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createHttpFetchProvider } from '../src/web/providers/http-fetch.js';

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

test('http-fetch：二进制内容直接跳过', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/binary` });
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

test('http-fetch：超长正文会被截断', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  const r = await createHttpFetchProvider().fetch({ url: `${srv.base}/html`, maxChars: 5 });
  assert.equal(r.truncated, true);
  assert.ok(r.content.length <= 5);
});

test('http-fetch：非 2xx 直接报错', async t => {
  const srv = await startServer();
  t.after(() => srv.close());

  await assert.rejects(() => createHttpFetchProvider().fetch({ url: `${srv.base}/missing` }), /HTTP 404/);
});