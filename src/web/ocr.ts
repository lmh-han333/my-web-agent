import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * 本地图片文字识别（tesseract）。
 *
 * 为什么需要：题库里有「某榜单第一名是谁」「某图表在第几个 epoch 交叉」这类题，
 * 答案只画在图片里，网页正文一个字都没有。纯文本管线再努力也拿不到，只能看图。
 *
 * 设计要点（都是通用机制，不含任何题目特判）：
 * - 不引 npm 依赖，直接调系统的 tesseract 二进制，缺了就当能力不可用（不影响其他题）；
 * - 只加载中文模型：实测同一张中文截图 chi_sim 12.7s、chi_sim+eng 18~28s，
 *   多挂一个 eng 模型几乎翻倍，而 chi_sim 模型本身就能认数字和英文代号。
 *   需要双语时用 OCR_LANGS=chi_sim+eng 覆盖；
 * - 两种版面模式：psm 6（整块文本，榜单/列表最准），读不出字且**没有超时**才退回 psm 3；
 *   第一遍是被超时 kill 的，说明这张图本来就慢，第二遍只会再烧一遍时间；
 * - tesseract 是「跑完才吐结果」，中途 kill 基本等于零输出，所以时间预算必须给够；
 * - 单次识别 + 单进程总量都有预算，避免一张大图把整题时间吃光；
 * - 按内容哈希缓存结果，同一张图重复抓取直接命中，不再烧一次 CPU。
 */

/** 默认只挂中文模型（数字/英文代号 chi_sim 也能认），双语用环境变量覆盖 */
const LANGS = process.env.OCR_LANGS ?? 'chi_sim';
const MAX_CHARS = Number(process.env.OCR_MAX_CHARS ?? 6_000);
/** 单张图的时间预算：整题只有 48s，一张图最多给 18s（本机 10~17s 是常态） */
const DEFAULT_TIMEOUT_MS = Number(process.env.OCR_TIMEOUT_MS ?? 18_000);
/** 一个进程（一道题）里 OCR 总共能花的时间：图多的题要留给后面的推理 */
const TOTAL_BUDGET_MS = Number(process.env.OCR_TOTAL_MS ?? 24_000);
/** 缓存条数：一道题最多看几张图，多了没意义 */
const CACHE_MAX = 8;

export type OcrStatus = 'ok' | 'empty' | 'timeout' | 'unavailable' | 'budget';

export interface OcrResult {
  text: string;
  status: OcrStatus;
  /** 实际花掉的时间，方便上层决定还要不要再抓图 */
  elapsedMs: number;
  /** 命中的是缓存（没花 CPU） */
  cached: boolean;
}

let available: boolean | null = null;
let spentMs = 0;
const cache = new Map<string, string>();

/** tesseract 是否可用（结果缓存，避免每题都探一次） */
export async function ocrAvailable(): Promise<boolean> {
  if (available != null) return available;
  available = await new Promise<boolean>(resolve => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    try {
      const p = spawn('tesseract', ['--version'], { stdio: 'ignore' });
      p.on('error', () => finish(false));
      p.on('close', code => finish(code === 0));
      setTimeout(() => {
        p.kill();
        finish(false);
      }, 5_000).unref?.();
    } catch {
      finish(false);
    }
  });
  return available;
}

/** 识别一张图片里的文字；识别不出内容时返回空串，由上层决定怎么说 */
export async function ocrImage(buf: Buffer, opts: { timeoutMs?: number } = {}): Promise<string> {
  return (await ocrImageWithStatus(buf, opts)).text;
}

/** 同上，但把「为什么没字」讲清楚：超时、纯图、预算用完，上层可以给出不同提示 */
export async function ocrImageWithStatus(buf: Buffer, opts: { timeoutMs?: number } = {}): Promise<OcrResult> {
  const startedAt = Date.now();
  const done = (status: OcrStatus, text = '', cached = false): OcrResult => ({
    status,
    text,
    cached,
    elapsedMs: Date.now() - startedAt,
  });

  if (!buf?.length) return done('empty');
  if (!(await ocrAvailable())) return done('unavailable');

  const key = crypto.createHash('sha1').update(buf).digest('hex');
  const hit = cache.get(key);
  if (hit != null) return done(hit ? 'ok' : 'empty', hit, true);

  const left = TOTAL_BUDGET_MS - spentMs;
  if (left < 8_000) return done('budget');
  const budget = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, left);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-'));
  const file = path.join(dir, 'page');
  try {
    await fs.writeFile(file, buf);

    // 两遍识别共享一份时间预算：第一遍给大头，第二遍只够兜底
    const first = Math.max(15_000, Math.round(budget * 0.7));
    const second = budget - first;

    const t0 = Date.now();
    const r1 = await runTesseract(file, '6', first);
    let text = tidy(r1.text);
    spentMs += Date.now() - t0;

    if (text.length >= 8) {
      remember(key, text);
      return done('ok', text.slice(0, MAX_CHARS));
    }

    // 第一遍被超时打断：这台机器上同一张图 13~18s 波动，差一点没跑完很常见，
    // 所以还有预算就原地重跑一遍同样的版面模式，而不是让模型再发一次请求去赌。
    if (r1.timedOut) {
      const rest = Math.min(TOTAL_BUDGET_MS - spentMs, 20_000);
      if (rest < 12_000) return done('timeout');

      const t2 = Date.now();
      const r2 = await runTesseract(file, '6', rest);
      spentMs += Date.now() - t2;
      text = tidy(r2.text);
      if (text.length >= 8) {
        remember(key, text);
        return done('ok', text.slice(0, MAX_CHARS));
      }
      return done(r2.timedOut ? 'timeout' : 'empty');
    }

    if (second < 6_000) {
      remember(key, '');
      return done(text ? 'ok' : 'empty', text.slice(0, MAX_CHARS));
    }

    const t1 = Date.now();
    const r2 = await runTesseract(file, '3', second);
    spentMs += Date.now() - t1;
    text = tidy(r2.text) || text;

    if (!text) remember(key, '');
    return text ? done('ok', text.slice(0, MAX_CHARS)) : done(r2.timedOut ? 'timeout' : 'empty');
  } catch {
    return done('empty');
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 本进程已花在 OCR 上的时间（毫秒），上层可据此判断还剩多少预算 */
export function ocrSpentMs(): number {
  return spentMs;
}

function remember(key: string, text: string): void {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest != null) cache.delete(oldest);
  }
  cache.set(key, text);
}

function runTesseract(file: string, psm: string, timeoutMs: number): Promise<{ text: string; timedOut: boolean }> {
  return new Promise<{ text: string; timedOut: boolean }>(resolve => {
    let out = '';
    let done = false;
    const finish = (text: string, timedOut = false) => {
      if (done) return;
      done = true;
      resolve({ text, timedOut });
    };

    let p: ReturnType<typeof spawn>;
    try {
      p = spawn('tesseract', [
        file,
        'stdout',
        '-l',
        LANGS,
        '--psm',
        psm,
        '-c',
        'preserve_interword_spaces=1',
      ]);
    } catch {
      finish('');
      return;
    }

    const timer = setTimeout(() => {
      p.kill();
      finish(out, true);
    }, timeoutMs);
    timer.unref?.();

    p.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf-8');
      if (out.length > MAX_CHARS * 3) p.kill();
    });
    p.on('error', () => {
      clearTimeout(timer);
      finish('');
    });
    p.on('close', () => {
      clearTimeout(timer);
      finish(out);
    });
  });
}

/**
 * 整理识别结果：去掉纯空白行、压缩多余空格。
 *
 * 榜单类图片 OCR 出来的典型形态是「1 某某 12345」这种一行一条，
 * 保留换行（行就是条目边界），只在同一行内压缩空格。
 */
function tidy(raw: string): string {
  return raw
    .replace(/\r/g, '')
    .split('\n')
    .map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(line => {
      if (!line) return false;
      // 丢掉只有符号/|、单字符的噪声行
      const meaningful = line.replace(/[^\p{L}\p{N}]/gu, '');
      return meaningful.length >= 2;
    })
    .join('\n')
    .trim();
}
