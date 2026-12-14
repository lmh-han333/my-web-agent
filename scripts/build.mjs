import { build } from 'esbuild';
import { rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });

// bench 入口：单文件 CJS，可直接被 `node dist/my-agent.cjs --baseurl ... prompt ...` 调用
await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/my-agent.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  packages: 'external',
  logLevel: 'info',
});

// 交互入口：@inquirer/core 是纯 ESM 包，CJS 里 require 不进来，所以打成 ESM
await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/my-agent-tui.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  logLevel: 'info',
});

console.log('构建完成: dist/my-agent.cjs（bench）, dist/my-agent-tui.mjs（交互）');