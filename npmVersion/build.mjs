/**
 * 打成单个文件 dist/cli.cjs：网页界面（Vite）和程序（esbuild，含 ssh2）都在里面。
 * 发布出去的包没有任何依赖，用户那里不用下载依赖、不用编译原生模块；
 * ssh2 的两个原生加速模块是可选的，这里排除掉（它自己会改用 Node 内置的加密）。
 */
import { build } from 'esbuild';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as buildWeb } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');
const { version } = JSON.parse(read('package.json'));
/** 打进成品的第三方库名 */
const used = new Set();
const record = (path) => {
  const match = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(path);
  if (match) used.add(match[1].replace(/\\/g, '/'));
};

rmSync(join(root, 'dist'), { recursive: true, force: true });

// ---- 网页界面
await buildWeb({
  configFile: join(root, 'vite.config.js'),
  plugins: [{ name: 'record-packages', generateBundle: (_options, bundle) => Object.values(bundle).forEach((chunk) => Object.keys(chunk.modules ?? {}).forEach(record)) }],
});
const webDir = join(root, 'dist', 'web');
const web = Object.fromEntries(readdirSync(webDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
  .map((file) => [`/${relative(webDir, file).split(sep).join('/')}`, readFileSync(file).toString('base64')]));

// ---- 程序（连同网页）
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/cli.js'],
  outfile: 'dist/cli.cjs',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  charset: 'utf8',
  banner: { js: '#!/usr/bin/env node' },
  external: ['cpu-features', '*.node'],
  define: { __VERSION__: JSON.stringify(version) },
  metafile: true,
  logLevel: 'warning',
  plugins: [{
    name: 'web-assets',
    setup(bundler) {
      bundler.onResolve({ filter: /^virtual:web-assets$/ }, () => ({ path: 'web-assets', namespace: 'web' }));
      bundler.onLoad({ filter: /.*/, namespace: 'web' }, () => ({ contents: `export default ${JSON.stringify(web)};`, loader: 'js' }));
    },
  }],
});
chmodSync(join(root, 'dist', 'cli.cjs'), 0o755);
rmSync(webDir, { recursive: true, force: true });
Object.keys(result.metafile.inputs).forEach(record);

// 打进去的第三方库，许可证要一起发出去
const notices = [...used].sort().map((name) => {
  const dir = join(root, 'node_modules', name);
  const info = JSON.parse(read('node_modules', name, 'package.json'));
  const files = readdirSync(dir).filter((file) => /^(licen[cs]e|copying)/i.test(file));
  const license = info.license ?? info.licenses?.map((l) => l.type).join(', ') ?? '见源码';
  const text = files.map((file) => read('node_modules', name, file).trim()).join('\n\n');
  // 个别包没有单独的许可证文件，写在 README 里
  const fallback = !text && existsSync(join(dir, 'README.md')) ? /#+\s*Licen[cs]e[\s\S]*/i.exec(read('node_modules', name, 'README.md'))?.[0] : '';
  return `${'='.repeat(72)}\n${name} ${info.version}（${license}）\n${'='.repeat(72)}\n${text || fallback || ''}\n`;
});
writeFileSync(join(root, 'dist', 'THIRD-PARTY-NOTICES.txt'), `dist/cli.cjs 里包含下列开源库：\n\n${notices.join('\n')}`);
console.log(`dist/cli.cjs 已生成（版本 ${version}，网页文件 ${Object.keys(web).length} 个，包含 ${[...used].sort().join('、')}）`);
