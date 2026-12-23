#!/usr/bin/env node
// 見積・提案・契約の Markdown（Git リポジトリ）を、sec.mjs import 用の JSONL にする。
//   node export-docs.mjs | node --disable-warning=ExperimentalWarning sec.mjs import
// 場所は local.json の docsRepo（リポジトリ）と docsDirs（その中の、顧客フォルダの親）。clients.json の dirs にある顧客だけが対象。
//isolate の顧客と、旧版（-v1 など）は出さない。何度実行してもよい。
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const { docsRepo, docsDirs } = JSON.parse(readFileSync(join(ROOT, 'local.json'), 'utf8')), REPO = resolve(ROOT, docsRepo);
for (const c of JSON.parse(readFileSync(join(ROOT, 'clients.json'), 'utf8'))) {
  if (c.isolate) continue;
  for (const base of (c.dirs ?? []).flatMap((d) => docsDirs.map((base) => `${base}/${d}`))) {
    if (!existsSync(join(REPO, base))) continue;
    for (const f of readdirSync(join(REPO, base), { recursive: true })) {
      if (!f.endsWith('.md') || /-v\d+\.md$/.test(f)) continue;
      const ref = `${base}/${f}`, raw = readFileSync(join(REPO, ref), 'utf8');
      const issued = raw.match(/発行日[:：|\s]*(\d{4})年(\d{1,2})月(\d{1,2})日/);
      const at = issued ? `${issued[1]}-${issued[2].padStart(2, '0')}-${issued[3].padStart(2, '0')}`
        : execFileSync('git', ['-C', REPO, 'log', '-1', '--format=%as', '--', ref], { encoding: 'utf8' }).trim();
      if (!at) { console.error(`日付が分からないため飛ばしました: ${ref}`); continue; }
      const body = raw.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/<(style|svg)[\s\S]*?<\/\1>/g, '').replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<br\s*\/?>|<\/(tr|div|li|p)>/g, '\n').replace(/<\/t[dh]>/g, ' | ').replace(/<[^>]+>/g, '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n');
      console.log(JSON.stringify({ source: '資料', ref, at, dir: '資料', client: c.name, subject: f, body }));
    }
  }
}
