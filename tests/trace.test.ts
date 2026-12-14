import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TraceRecorder } from '../src/trace.js';

function readTrace(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, 'utf-8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function tempTrace(): { recorder: TraceRecorder; file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
  const file = path.join(dir, 'math_trace.jsonl');
  return {
    recorder: new TraceRecorder(file, []),
    file,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('seq 从 0 连续、turn 起步为 1、system 用 turn 0', () => {
  const { recorder, file, cleanup } = tempTrace();
  recorder.system('sys');
  recorder.user('q');
  recorder.assistant('');
  recorder.tool('web_search', { query: 'x' }, 'ok');
  recorder.close();

  const lines = readTrace(file);
  lines.forEach((rec, i) => assert.equal(rec.seq, i));
  assert.equal(lines[0]?.turn, 0);
  assert.equal(lines[1]?.turn, 1);
  cleanup();
});

/**
 * bench 的校验规则是「end_time 不能早于 time」。
 * 早期实现把 time 取成写盘那一刻，写盘又晚于工具结束，于是 time > end_time，
 * 平台判 output_error（实测在第 3 题上命中）。这里锁死这个不变量。
 */
test('tool 记录的 end_time 不早于 time', () => {
  const { recorder, file, cleanup } = tempTrace();
  recorder.system('sys');
  // 开始/结束都显式早于写盘时刻，复现「time 取写盘时间」会失败的场景
  recorder.tool('web_search', { query: 'a' }, 'ok', 1_000, 1_500);
  recorder.tool('web_fetch', { url: 'https://example.com' }, 'ok', 2_000);
  recorder.close();

  const tools = readTrace(file).filter(r => r.role === 'tool');
  assert.equal(tools.length, 2);
  for (const rec of tools) {
    const time = rec.time as number;
    const endTime = rec.end_time as number;
    assert.ok(endTime >= time, `end_time(${endTime}) 早于 time(${time})`);
  }
  // 只给开始时间时，结束时间至少等于开始时间
  assert.equal(tools[1]?.time, 2_000);
  assert.ok((tools[1]?.end_time as number) >= 2_000);
  cleanup();
});

test('凭据在写入前被抹掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
  const file = path.join(dir, 't.jsonl');
  const recorder = new TraceRecorder(file, ['sk-abcdef123456']);
  recorder.user('用 sk-abcdef123456 这个 key 去查');
  recorder.tool('web_fetch', { url: 'https://x.com', token: 'sk-abcdef123456' }, 'ok sk-abcdef123456');
  recorder.close();

  const raw = fs.readFileSync(file, 'utf-8');
  assert.ok(!raw.includes('sk-abcdef123456'));
  assert.ok(raw.includes('[REDACTED]'));
  fs.rmSync(dir, { recursive: true, force: true });
});