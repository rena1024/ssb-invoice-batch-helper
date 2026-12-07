/**
 * 构建脚本：esbuild 打包 → dist/（可直接「加载已解压的扩展程序」）
 * 用法：node build.mjs [--watch] [--dev]
 */
import * as esbuild from 'esbuild';
import { mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const SRC = resolve(ROOT, 'src');
const DIST = resolve(ROOT, 'dist');
const watch = process.argv.includes('--watch');
const dev = process.argv.includes('--dev');

function copyStatic() {
  copyFileSync(resolve(SRC, 'manifest.json'), resolve(DIST, 'manifest.json'));
  mkdirSync(resolve(DIST, 'sidepanel'), { recursive: true });
  copyFileSync(resolve(SRC, 'sidepanel/index.html'), resolve(DIST, 'sidepanel/index.html'));
  copyFileSync(resolve(SRC, 'sidepanel/panel.css'), resolve(DIST, 'sidepanel/panel.css'));
  mkdirSync(resolve(DIST, 'icons'), { recursive: true });
  for (const size of [16, 48, 128]) {
    const icon = `icons/icon${size}.png`;
    copyFileSync(resolve(SRC, icon), resolve(DIST, icon));
  }
}

const common = {
  bundle: true,
  format: 'iife',
  target: 'chrome116',
  platform: 'browser',
  minify: !dev,
  sourcemap: dev ? 'inline' : false,
  logLevel: 'info',
  legalComments: 'none',
};

const configs = [
  { ...common, entryPoints: [resolve(SRC, 'background/service-worker.ts')], outfile: resolve(DIST, 'background.js') },
  { ...common, entryPoints: [resolve(SRC, 'content/index.ts')], outfile: resolve(DIST, 'content.js') },
  { ...common, entryPoints: [resolve(SRC, 'sidepanel/panel.ts')], outfile: resolve(DIST, 'sidepanel/panel.js') },
];

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
copyStatic();

if (watch) {
  for (const cfg of configs) {
    const ctx = await esbuild.context(cfg);
    await ctx.watch();
  }
  console.log('watching…');
} else {
  await Promise.all(configs.map((cfg) => esbuild.build(cfg)));
  console.log(`build ok → ${DIST}`);
}
