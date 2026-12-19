// Build a second static entry without module imports. Leave index.html readable
// and keep the two entry points on exactly the same editing and export code.
const {buildSync} = require('esbuild');
const {existsSync, readFileSync, writeFileSync} = require('node:fs');
const root = existsSync('dist/index.html') ? 'dist/' : '';
const read = file => readFileSync(root + file, 'utf8');
const build = buildSync({
  entryPoints: [root + 'app.mjs'], bundle: true, format: 'iife',
  target: ['safari15.4', 'chrome93'], write: false, minify: true,
  legalComments: 'inline', charset: 'utf8',
});
const js = build.outputFiles[0].text;
if (/<\/script/i.test(js)) throw new Error('Inline script contains an HTML delimiter');
const html = read('index.html')
  .replace(/ *<link rel="modulepreload".*\n/g, '')
  .replace(/ *<script type="module".*\n/g, '')
  .replace(/<link rel="stylesheet".*\/>/, () => '<style>' + read('style.css') + '</style>')
  .replace('href="./wechat.html">打开微信兼容版','href="./">打开标准版')
  .replace('</body>', () => '<script>' + js + '</script>\n</body>');
writeFileSync(root + 'wechat.html', html);
console.log('wechat.html', Buffer.byteLength(html), 'bytes');
