/**
 * 把英文 / 韩文词典（lib/i18n-en.ts、lib/i18n-ko.ts）拆成单独的 JSON 文件：public/i18n/en.<hash>.json、ko.<hash>.json。
 * 以前两张表打进了每个人都要下载的 JS（最大的那个包 466KB），中文用户也要下；现在只有用英文 / 韩文的人才去拉自己那一份。
 * 韩文表里已经合进了英文（韩文缺的退英文），韩文用户只拉一个文件。
 * 文件名带内容哈希：词典没变就一直走浏览器缓存。文件名写到 lib/i18n-files.json 给 lib/i18n.ts 用。
 * dev / build / typecheck 前自动跑（package.json 的 pre 脚本）；生成的文件不进 git。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const { EN } = await import('./lib/i18n-en.ts');
const { KO } = await import('./lib/i18n-ko.ts');

const outDir = path.join(dir, 'public', 'i18n');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const files = {};
for (const [lang, table] of [['en', EN], ['ko', { ...EN, ...KO }]]) {
  const body = JSON.stringify(table);
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 10);
  const name = `${lang}.${hash}.json`;
  fs.writeFileSync(path.join(outDir, name), body);
  files[lang] = `/i18n/${name}`;
}
fs.writeFileSync(path.join(dir, 'lib', 'i18n-files.json'), `${JSON.stringify(files, null, 2)}\n`);
console.log('[i18n] 词典文件：', files);
