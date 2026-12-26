import { build, context } from 'esbuild';
import { builtinModules } from 'node:module';

const isProd = process.argv[2] === 'production';

const options = {
  entryPoints: ['src/main.ts'],
  outfile: 'main.js',
  bundle: true,
  format: 'cjs',
  target: 'es2022',
  platform: 'node',
  logLevel: 'info',
  sourcemap: isProd ? false : 'inline',
  minify: isProd,
  external: [
    'obsidian',
    'electron',
    '@codemirror/autocomplete',
    '@codemirror/collab',
    '@codemirror/commands',
    '@codemirror/language',
    '@codemirror/lint',
    '@codemirror/search',
    '@codemirror/state',
    '@codemirror/view',
    '@lezer/common',
    '@lezer/highlight',
    '@lezer/lr',
    ...builtinModules,
    ...builtinModules.map((m) => 'node:' + m),
  ],
};

if (isProd) {
  await build(options);
} else {
  const ctx = await context(options);
  await ctx.watch();
}
