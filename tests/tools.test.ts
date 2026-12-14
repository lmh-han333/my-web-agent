import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWriteFileTool } from '../src/tools/fs-tools.js';
import { createWebSearchTool } from '../src/tools/web-tools.js';
import type { WebService } from '../src/web/service.js';
import type { WebSearchResult } from '../src/web/types.js';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'my-web-agent-'));
}

test('write_file：正常写入并回调相对路径', async () => {
  const root = tmpRoot();
  const written: string[] = [];
  const tool = createWriteFileTool({ root, onWrite: rel => written.push(rel) });

  const out = await tool.run({ path: 'reports/a.txt', content: 'hello' });
  assert.match(out, /写入成功/);
  assert.equal(fs.readFileSync(path.join(root, 'reports/a.txt'), 'utf-8'), 'hello');
  assert.deepEqual(written, ['reports/a.txt']);
});

test('write_file：拒绝 ../ 逃逸与绝对路径', async () => {
  const root = tmpRoot();
  const tool = createWriteFileTool({ root });

  assert.match(await tool.run({ path: '../escape.txt', content: 'x' }), /只允许写入工作目录/);
  assert.match(await tool.run({ path: '/etc/passwd', content: 'x' }), /只允许写入工作目录/);
  assert.equal(fs.existsSync(path.join(root, '..', 'escape.txt')), false);
});

test('write_file：兼容 bench 示例里的 text 字段', async () => {
  const root = tmpRoot();
  const tool = createWriteFileTool({ root });

  const out = await tool.run({ path: 'answer.txt', text: '42' });
  assert.match(out, /写入成功/);
  assert.equal(fs.readFileSync(path.join(root, 'answer.txt'), 'utf-8'), '42');
});

test('web_search 工具：输出里带来源后端与 URL', async () => {
  const fakeResult: WebSearchResult = {
    query: 'go',
    providerId: 'fusion(deepseek+bing)',
    results: [
      {
        title: 'Go 官网',
        url: 'https://go.dev',
        summary: 'Go 语言官网',
        sources: ['deepseek', 'bing'],
        authority: 5,
        date: '2026-08-18T00:00:00Z',
      },
    ],
  };

  const web = { search: async () => fakeResult } as unknown as WebService;
  const tool = createWebSearchTool(web, { defaultMaxResults: 3 });
  const out = await tool.run({ query: 'go' });

  assert.match(out, /命中 1 条/);
  assert.match(out, /fusion\(deepseek\+bing\)/);
  assert.match(out, /来源: deepseek \+ bing/);
  assert.match(out, /https:\/\/go\.dev/);
});

test('web_search 工具：query 为空时不调用后端', async () => {
  let called = false;
  const web = {
    search: async () => {
      called = true;
      return { query: '', providerId: 'x', results: [] };
    },
  } as unknown as WebService;

  const tool = createWebSearchTool(web);
  assert.match(await tool.run({ query: '   ' }), /query 不能为空/);
  assert.equal(called, false);
});