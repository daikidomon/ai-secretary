#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// AI秘書の台帳。使い方は `node sec.mjs help`、運用ルールは SECRETARY.md。
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { readFileSync, mkdirSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openArchive, ARCHIVE_COMMANDS, ARCHIVE_HELP } from './archive.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.SEC_DB || join(ROOT, 'secretary.db');
const CONFIG = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const KINDS = ['返信', '見積', '日程調整', '契約', '請求', '作業', 'リマインド'];
const BALLS = ['自分', '相手'];
const SOURCES = ['gmail', 'slack', 'chatwork', 'line', 'lancers', 'defform', 'meeting', 'calendar', '電話', '報告', 'その他'];

const HELP = `AI秘書の台帳

  node sec.mjs brief                         朝夕の報告用に、急ぐ順で一覧を出す
  node sec.mjs list [--client 名前] [--kind 見積] [--ball 自分|相手] [--all]
  node sec.mjs show <id>                     1件の詳細と履歴
  node sec.mjs add --kind <種別> --client <顧客> --title <件名> [--contact 担当者] [--detail 内容]
       [--ball 自分|相手] [--since 発生日] [--due 期限] [--remind 催促日] [--amount 円]
       [--source gmail] [--ref スレッドID] [--url リンク]
       同じ --source と --ref と --kind の未完了があれば、追加せずその id を返す
  node sec.mjs update <id> [上と同じ項目] [--note 経緯]
  node sec.mjs done <id> [--note 経緯]       完了
  node sec.mjs cancel <id> [--note 理由]     取消
  node sec.mjs log --source <経路> --summary <要約> [--client 顧客] [--ref ID] [--item id]
       受け取った連絡やオーナーの報告を記録する。同じ --source と --ref は二重に記録しない
  node sec.mjs history [--client 名前] [--days 14]
  node sec.mjs seen --source gmail --ref <ID>   記録済みなら yes（終了コード0）、未記録なら no（1）
  node sec.mjs mark <名前> [値]              最終確認時刻などの保存・表示（値 now で現在時刻）
  node sec.mjs backup                        backup/ に控えを作る（新しい14個を残す）
${ARCHIVE_HELP}

種別: ${KINDS.join(' / ')}
経路: ${SOURCES.join(' / ')}
日付は YYYY-MM-DD。期限を省くと種別ごとの既定（config.json の営業日数）が入る。`;

const fail = (m) => { console.error(`エラー: ${m}`); process.exit(2); };
const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const now = () => (process.env.SEC_NOW ? new Date(process.env.SEC_NOW) : new Date());
const today = () => fmt(now());
const stamp = () => `${today()} ${pad(now().getHours())}:${pad(now().getMinutes())}`;
const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const isBusiness = (d) => d.getDay() !== 0 && d.getDay() !== 6 && !CONFIG.closedDays.includes(fmt(d));
function addBusiness(from, n) {
  const d = parse(from);
  if (n === 0) return from;
  while (n > 0) { d.setDate(d.getDate() + 1); if (isBusiness(d)) n--; }
  return fmt(d);
}
const diffDays = (a, b) => Math.round((parse(b) - parse(a)) / 864e5);
function checkDate(name, v) {
  if (v === undefined || v === '') return v === '' ? null : undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || fmt(parse(v)) !== v) fail(`--${name} は実在する日付を YYYY-MM-DD で指定してください（${v}）`);
  return v;
}
const oneOf = (name, v, list) => { if (v !== undefined && !list.includes(v)) fail(`--${name} は ${list.join(' / ')} のいずれか（${v}）`); return v; };

const db = new DatabaseSync(DB_PATH);
chmodSync(DB_PATH, 0o600);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, client TEXT NOT NULL, contact TEXT, title TEXT NOT NULL, detail TEXT,
  ball TEXT NOT NULL DEFAULT '自分' CHECK (ball IN ('自分','相手')),   -- 次に動く側
  since_on TEXT NOT NULL,                                             -- 発生日（依頼や約束があった日）
  due_on TEXT, remind_on TEXT,                                        -- 自分の期限 / 相手への催促日
  amount INTEGER, status TEXT NOT NULL DEFAULT '未完了' CHECK (status IN ('未完了','完了','取消')),
  source TEXT NOT NULL, ref TEXT, url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, done_on TEXT);
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, source TEXT NOT NULL, client TEXT, summary TEXT NOT NULL,
  ref TEXT, item_id INTEGER REFERENCES items(id));
CREATE UNIQUE INDEX IF NOT EXISTS log_ref ON log(source, ref) WHERE ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS items_open_ref ON items(source, ref, kind) WHERE ref IS NOT NULL AND status = '未完了';
CREATE TABLE IF NOT EXISTS marks (name TEXT PRIMARY KEY, value TEXT NOT NULL);`);

const str = { type: 'string' };
const { values: o, positionals } = (() => {
  try {
    return parseArgs({ allowPositionals: true, options: {
      kind: str, client: str, contact: str, title: str, detail: str, ball: str, since: str, due: str, remind: str,
      amount: str, source: str, ref: str, url: str, note: str, summary: str, item: str, days: str, all: { type: 'boolean' },
      topic: str, rule: str, basis: str, query: str, limit: str, hours: str, yes: { type: 'boolean' } } });
  } catch (e) { fail(e.message); }
})();
const [cmd = 'help', arg, arg2] = positionals;
const writeLog = (source, client, summary, ref, itemId) =>
  db.prepare('INSERT INTO log (at, source, client, summary, ref, item_id) VALUES (?,?,?,?,?,?)')
    .run(stamp(), source, client ?? null, summary, ref ?? null, itemId ?? null);
const getItem = (id) => db.prepare('SELECT * FROM items WHERE id = ?').get(Number(id)) ?? fail(`id ${id} の項目がありません`);
const amountOf = (v) => {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) fail('--amount は円単位の整数で指定してください');
  return Number(v);
};
function line(i) {
  const t = today();
  const s = [`#${i.id} [${i.kind}] ${i.client}${i.contact ? ` ${i.contact}` : ''}: ${i.title}`];
  const facts = [];
  if (i.ball === '自分' && i.due_on) {
    const d = diffDays(t, i.due_on);
    facts.push(d < 0 ? `期限 ${i.due_on}（${-d}日超過）` : d === 0 ? `期限 今日` : `期限 ${i.due_on}（あと${d}日）`);
  }
  if (i.ball === '相手') facts.push(`相手待ち${i.remind_on ? `・確認日 ${i.remind_on}` : ''}`);
  facts.push(`発生から${diffDays(i.since_on, t)}日`);
  if (i.amount) facts.push(`${i.amount.toLocaleString('ja-JP')}円`);
  s.push(`    ${facts.join(' / ')}`);
  if (i.detail) s.push(`    ${i.detail.replace(/\n/g, '\n    ')}`);
  if (i.url) s.push(`    ${i.url}`);
  return s.join('\n');
}

const archive = openArchive({ db, root: ROOT, o, args: positionals.slice(1), fail, stamp, today, checkDate, amountOf, getItem, oneOf, KINDS, SOURCES });

if (ARCHIVE_COMMANDS.includes(cmd)) await archive[cmd]();
else switch (cmd) {
  case 'help': console.log(HELP); break;

  case 'add': {
    for (const k of ['kind', 'client', 'title']) if (!o[k]) fail(`--${k} は必須です`);
    oneOf('kind', o.kind, KINDS); oneOf('ball', o.ball, BALLS); oneOf('source', o.source, SOURCES);
    const source = o.source ?? '報告', ball = o.ball ?? '自分';
    if (o.ref) {
      const dup = db.prepare("SELECT id, title FROM items WHERE source=? AND ref=? AND kind=? AND status='未完了'").get(source, o.ref, o.kind);
      if (dup) { console.log(`登録済み #${dup.id}: ${dup.title}（変更は update ${dup.id}）`); break; }
    }
    const since = checkDate('since', o.since) ?? today();
    const due = checkDate('due', o.due) ?? (ball === '自分' ? addBusiness(since, CONFIG.defaultDueBusinessDays[o.kind]) : null);
    const remind = checkDate('remind', o.remind) ?? (ball === '相手' ? addBusiness(since, CONFIG.followUpBusinessDays[o.kind] ?? CONFIG.followUpBusinessDays['既定']) : null);
    const r = db.prepare(`INSERT INTO items (kind, client, contact, title, detail, ball, since_on, due_on, remind_on, amount, source, ref, url, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(o.kind, o.client, o.contact ?? null, o.title, o.detail ?? null, ball, since, due, remind,
      amountOf(o.amount) ?? null, source, o.ref ?? null, o.url ?? null, stamp(), stamp());
    writeLog('その他', o.client, `台帳に追加: ${o.title}`, null, r.lastInsertRowid);
    console.log(`追加しました\n${line(getItem(r.lastInsertRowid))}`);
    break;
  }

  case 'update': {
    const i = getItem(arg);
    oneOf('kind', o.kind, KINDS); oneOf('ball', o.ball, BALLS); oneOf('source', o.source, SOURCES);
    const set = { kind: o.kind, client: o.client, contact: o.contact, title: o.title, detail: o.detail, ball: o.ball,
      since_on: checkDate('since', o.since), due_on: checkDate('due', o.due), remind_on: checkDate('remind', o.remind),
      amount: amountOf(o.amount), source: o.source, ref: o.ref, url: o.url };
    // 相手に渡したのに確認日がないと忘れるので、必ず入れる。戻ってきたときの期限も同じ
    if (o.ball === '相手' && i.ball !== '相手' && !o.remind) set.remind_on = addBusiness(today(), CONFIG.followUpBusinessDays[o.kind ?? i.kind] ?? CONFIG.followUpBusinessDays['既定']);
    if (o.ball === '自分' && i.ball !== '自分' && !o.due) set.due_on = addBusiness(today(), CONFIG.defaultDueBusinessDays[o.kind ?? i.kind]);
    const keys = Object.keys(set).filter((k) => set[k] !== undefined);
    if (!keys.length && !o.note) fail('変更する項目がありません');
    db.prepare(`UPDATE items SET ${[...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => set[k]), stamp(), i.id);
    writeLog('その他', i.client, o.note ?? `更新: ${keys.join(', ')}`, null, i.id);
    console.log(`更新しました\n${line(getItem(i.id))}`);
    break;
  }

  case 'done': case 'cancel': {
    const i = getItem(arg), status = cmd === 'done' ? '完了' : '取消';
    db.prepare('UPDATE items SET status = ?, done_on = ?, updated_at = ? WHERE id = ?').run(status, today(), stamp(), i.id);
    writeLog('その他', i.client, `${status}: ${i.title}${o.note ? `（${o.note}）` : ''}`, null, i.id);
    console.log(`${status}にしました: #${i.id} ${i.client} ${i.title}`);
    break;
  }

  case 'list': {
    const where = [], p = [];
    if (!o.all) where.push("status = '未完了'");
    if (o.client) { where.push('(client LIKE ? OR contact LIKE ?)'); p.push(`%${o.client}%`, `%${o.client}%`); }
    if (o.kind) { where.push('kind = ?'); p.push(oneOf('kind', o.kind, KINDS)); }
    if (o.ball) { where.push('ball = ?'); p.push(oneOf('ball', o.ball, BALLS)); }
    const rows = db.prepare(`SELECT * FROM items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY COALESCE(CASE ball WHEN '自分' THEN due_on ELSE remind_on END, '9999'), id`).all(...p);
    console.log(rows.length ? rows.map((r) => (r.status === '未完了' ? '' : `（${r.status} ${r.done_on}）`) + line(r)).join('\n') : '該当なし');
    break;
  }

  case 'show': {
    const i = getItem(arg);
    console.log(`${i.status === '未完了' ? '' : `（${i.status} ${i.done_on}）`}${line(i)}`);
    for (const l of db.prepare('SELECT * FROM log WHERE item_id = ? ORDER BY id').all(i.id)) console.log(`  ${l.at} ${l.summary}`);
    break;
  }

  case 'brief': {
    const t = today(), next = addBusiness(t, 1);
    const rows = db.prepare("SELECT * FROM items WHERE status = '未完了'").all();
    const mine = rows.filter((r) => r.ball === '自分').sort((a, b) => (a.due_on ?? '9999').localeCompare(b.due_on ?? '9999') || a.since_on.localeCompare(b.since_on));
    const theirs = rows.filter((r) => r.ball === '相手').sort((a, b) => (a.remind_on ?? '9999').localeCompare(b.remind_on ?? '9999'));
    const sections = [
      ['期限超過', mine.filter((r) => r.due_on && r.due_on < t)],
      ['今日が期限', mine.filter((r) => r.due_on === t)],
      [`次の営業日まで（${next}）`, mine.filter((r) => r.due_on > t && r.due_on <= next)],
      ['相手に確認する時期', theirs.filter((r) => !r.remind_on || r.remind_on <= t)],
      ['見積（上記以外・自分の番）', mine.filter((r) => r.kind === '見積' && (!r.due_on || r.due_on > next))],
      ['その他の自分の番', mine.filter((r) => r.kind !== '見積' && (!r.due_on || r.due_on > next))],
      ['相手待ち（確認日前）', theirs.filter((r) => r.remind_on && r.remind_on > t)],
    ];
    console.log(`台帳 ${stamp()} / 自分の番 ${mine.length}件・相手待ち ${theirs.length}件`);
    for (const [name, list] of sections) if (list.length) console.log(`\n■ ${name}（${list.length}）\n${list.map(line).join('\n')}`);
    break;
  }

  case 'log': {
    if (!o.summary) fail('--summary は必須です');
    const source = oneOf('source', o.source, SOURCES) ?? '報告';
    if (o.ref && db.prepare('SELECT 1 FROM log WHERE source = ? AND ref = ?').get(source, o.ref)) { console.log('記録済み'); break; }
    const item = o.item ? getItem(o.item) : null;
    writeLog(source, o.client ?? item?.client, o.summary, o.ref, item?.id);
    console.log('記録しました');
    break;
  }

  case 'seen': {
    if (!o.source || !o.ref) fail('--source と --ref は必須です');
    const hit = db.prepare('SELECT 1 FROM log WHERE source = ? AND ref = ?').get(oneOf('source', o.source, SOURCES), o.ref);
    console.log(hit ? 'yes' : 'no');
    process.exitCode = hit ? 0 : 1;
    break;
  }

  case 'history': {
    const d = now(); d.setDate(d.getDate() - Number(o.days ?? 14));
    const rows = db.prepare(`SELECT * FROM log WHERE at >= ? ${o.client ? 'AND client LIKE ?' : ''} ORDER BY id DESC LIMIT 200`).all(fmt(d), ...(o.client ? [`%${o.client}%`] : []));
    console.log(rows.length ? rows.map((l) => `${l.at} [${l.source}] ${l.client ?? '-'}: ${l.summary}${l.item_id ? ` (#${l.item_id})` : ''}`).join('\n') : '記録なし');
    break;
  }

  case 'mark': {
    if (!arg) { for (const m of db.prepare('SELECT * FROM marks').all()) console.log(`${m.name} ${m.value}`); break; }
    if (arg2) db.prepare('INSERT INTO marks VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(arg, arg2 === 'now' ? stamp() : arg2);
    console.log(db.prepare('SELECT value FROM marks WHERE name = ?').get(arg)?.value ?? '未設定');
    break;
  }

  case 'backup': {
    const dir = join(ROOT, 'backup'); mkdirSync(dir, { recursive: true });
    const n = now(), f = join(dir, `secretary-${today().replace(/-/g, '')}-${pad(n.getHours())}${pad(n.getMinutes())}${pad(n.getSeconds())}.db`);
    db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`);
    chmodSync(f, 0o600);
    const old = readdirSync(dir).filter((x) => /^secretary-\d{8}-\d{6}\.db$/.test(x)).sort().slice(0, -14);
    for (const x of old) rmSync(join(dir, x));
    console.log(f);
    break;
  }

  default: fail(`不明なコマンド: ${cmd}\n\n${HELP}`);
}
