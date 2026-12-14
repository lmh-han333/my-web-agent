import test from 'node:test';
import assert from 'node:assert/strict';

import { fuseSearchResults, normalizeUrl } from '../src/web/normalize.js';

test('normalizeUrl 去掉 www、尾斜杠、hash 和跟踪参数', () => {
  assert.equal(
    normalizeUrl('https://www.Example.com/a/?utm_source=x&id=3#top'),
    'example.com/a?id=3',
  );
});

test('normalizeUrl 对非法输入不抛错', () => {
  assert.equal(normalizeUrl('not a url'), 'not a url');
  assert.equal(normalizeUrl(''), '');
});

test('RRF 融合：跨后端同一条结果合并并加权', () => {
  const fused = fuseSearchResults(
    [
      {
        providerId: 'deepseek',
        weight: 1.2,
        results: [
          { title: 'A', url: 'https://a.com/x', summary: '短' },
          { title: 'B', url: 'https://b.com', summary: 'B 的摘要' },
        ],
      },
      {
        providerId: 'bing',
        results: [
          { title: 'A2', url: 'http://a.com/x/', summary: '这里是一段更长更完整的摘要' },
          { title: 'C', url: 'https://c.com', summary: 'C' },
        ],
      },
    ],
    { limit: 5 },
  );

  assert.equal(fused.length, 3, '两条 A 应该被去重合并');

  const a = fused.find(i => i.url.includes('a.com'));
  assert.ok(a);
  assert.deepEqual([...(a!.sources ?? [])].sort(), ['bing', 'deepseek']);
  assert.ok((a!.score ?? 0) > 0);
  assert.match(a!.summary, /更长更完整/, '合并时保留更完整的摘要');
});

test('RRF 融合：多后端命中的结果排在单后端命中之前', () => {
  const fused = fuseSearchResults(
    [
      { providerId: 'deepseek', results: [{ title: 'only-deepseek', url: 'https://one.com', summary: '' }] },
      { providerId: 'bing', results: [{ title: 'shared', url: 'https://two.com', summary: '' }] },
      { providerId: 'so360', results: [{ title: 'shared', url: 'https://two.com', summary: '' }] },
    ],
    { limit: 5 },
  );

  assert.equal(fused[0]?.url, 'https://two.com');
  assert.equal(fused[0]?.sources?.length, 2);
});