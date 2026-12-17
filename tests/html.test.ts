import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeBingRedirect,
  decodeEntities,
  detectCharset,
  extractLinks,
  htmlToText,
  resolveUrl,
  stripTags,
} from '../src/web/html.js';

test('decodeEntities 处理命名实体与数字实体', () => {
  assert.equal(decodeEntities('a&amp;b&lt;c&gt;d&#39;e&nbsp;f'), "a&b<c>d'e f");
  assert.equal(decodeEntities('&#x4e2d;&#25991;'), '中文');
  assert.equal(decodeEntities('&unknown;'), '&unknown;');
});

test('stripTags 只保留文字', () => {
  assert.equal(stripTags('<b>你好</b> <i>世界</i>'), '你好 世界');
});

test('htmlToText 把图片保留成可抓地址（懒加载属性优先）', () => {
  const html = `
    <p>本期榜单如下：</p>
    <img src="/static/placeholder.gif" data-src="/uploads/rank-11.png" alt="11月榜单">
    <img src="https://cdn.example.com/a.jpg">
    <img>
  `;
  const text = htmlToText(html, 'https://example.com/post/1');

  // 懒加载站点的 src 是占位图，真地址在 data-src —— 必须取 data-src
  assert.match(text, /\[图片: https:\/\/example\.com\/uploads\/rank-11\.png 说明:11月榜单\]/);
  assert.match(text, /\[图片: https:\/\/cdn\.example\.com\/a\.jpg\]/);
  assert.doesNotMatch(text, /placeholder\.gif/, '占位图地址不应出现');

  // 没给 base 时相对地址无法解析，就干脆不产出标记，不能产出半截路径
  assert.doesNotMatch(htmlToText('<img src="/a.png">'), /\[图片:/);
});

test('extractLinks 交出真实分页入口（去重、绝对化、跳过空链接）', () => {
  const html = `
    <div class="pager">
      <a href="/cs/22291/list.htm">上一页</a>
      <a href="/cs/22291/list3.htm">下一页</a>
      <a href="/cs/22291/list3.htm">下一页</a>
      <a href="javascript:void(0)">尾页</a>
      <a href="#top">顶部</a>
      <a href="list9.htm"><span>尾页</span></a>
    </div>`;
  const links = extractLinks(html, 'https://www2.scut.edu.cn/cs/22291/list2.htm');

  assert.deepEqual(
    links.map(l => l.url),
    [
      'https://www2.scut.edu.cn/cs/22291/list.htm',
      'https://www2.scut.edu.cn/cs/22291/list3.htm',
      'https://www2.scut.edu.cn/cs/22291/list9.htm',
    ],
  );
  assert.equal(links[1].text, '下一页');
  assert.equal(links[2].text, '尾页');
});

test('htmlToText 去掉脚本样式并按块级标签断行', () => {
  const html = `
    <html><head><title>T</title><style>.a{color:red}</style></head>
    <body>
      <script>alert('x')</script>
      <nav>导航</nav>
      <h1>标题</h1>
      <p>第一段 &amp; 内容</p>
      <p>第二段</p>
      <ul><li>条目一</li><li>条目二</li></ul>
    </body></html>`;

  const text = htmlToText(html);
  assert.doesNotMatch(text, /alert|color:red/);
  assert.doesNotMatch(text, /导航/);
  assert.match(text, /标题/);
  assert.match(text, /第一段 & 内容/);
  assert.match(text, /条目一/);
  assert.ok(text.split('\n').length >= 4, '块级元素要产生换行');
});

test('detectCharset 优先读 header，其次读 meta', () => {
  assert.equal(detectCharset('text/html; charset=GBK', Buffer.from('')) , 'gb18030');
  assert.equal(
    detectCharset('text/html', Buffer.from('<meta charset="gb2312"><body>中文', 'latin1')),
    'gb18030',
  );
  assert.equal(detectCharset('text/html', Buffer.from('<html><body>hello')), 'utf-8');
});

test('decodeBingRedirect 还原 base64url 真实地址', () => {
  const real = 'https://example.com/doc?id=1';
  const b64 = Buffer.from(real, 'utf-8').toString('base64url');
  const wrapped = `https://www.bing.com/ck/a?!&&p=abc&u=a1${b64}&ntb=1`;
  assert.equal(decodeBingRedirect(wrapped), real);
  assert.equal(decodeBingRedirect('https://example.com/x'), 'https://example.com/x');
});

test('resolveUrl 过滤 javascript: 等非法链接', () => {
  assert.equal(resolveUrl('/a/b', 'https://x.com'), 'https://x.com/a/b');
  assert.equal(resolveUrl('javascript:void(0)', 'https://x.com'), undefined);
  assert.equal(resolveUrl('mailto:a@b.com', 'https://x.com'), undefined);
});