// 過去のやり取りと、そこから学んだこと。sec.mjs から呼ばれる。
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const TOPICS = ['文面', '見積', '対応', '日程', '判断'];
export const ARCHIVE_COMMANDS = ['import', 'search', 'read', 'quote', 'learn', 'lessons', 'confirm', 'retire', 'draft', 'sent', 'review', 'reviewed', 'recall', 'stats', 'forget'];
export const ARCHIVE_HELP = `
過去のやり取りと学習
  node sec.mjs recall --client <顧客> [--kind 見積] [--query 語]   下書きの前に必ず見る（学び・直された例・直近のやり取り）
  node sec.mjs search <語> [--client 顧客] [--limit 10]            本文の検索。語を空白で区切るとすべて含むもの
  node sec.mjs read <番号>                                         やり取り1件の全文
  node sec.mjs learn --topic <${TOPICS.join('|')}> --rule <内容> --basis <根拠> [--client 顧客]   学びの案を登録（顧客を省くと共通）
  node sec.mjs lessons [--client 顧客] [--all] / confirm <番号> / retire <番号>   一覧 / オーナーが認めたら確定 / 廃止
  node sec.mjs draft --client <顧客> --kind <種別> [--ref スレッドID] [--item id]  < 本文   作った下書きを残す
  node sec.mjs sent <下書き番号>  < 本文                           実際に送った文を残す（同じスレッドの送信を import すると自動で入る）
  node sec.mjs review / reviewed <下書き番号>                      直されたのに学びにしていない下書き / 確認済みにする
  node sec.mjs quote add --client <顧客> --title <件名> --amount <税別円> [--hours 時間] [--since 発行日] [--url 場所] [--note 補足]
  node sec.mjs quote list [--client 顧客] / quote result <番号> <提出中|受注|失注|不明> [--note 理由]
  node sec.mjs import < messages.jsonl                             1行1件 {source, ref, thread, at, dir, client|contact, subject, body}
  node sec.mjs stats                                               件数
  node sec.mjs forget --client <顧客> [--yes]                      その顧客の情報をすべて消す（--yes なしは件数の確認だけ）`;

const SCHEMA = `PRAGMA secure_delete = ON;
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, ref TEXT NOT NULL, thread TEXT, at TEXT NOT NULL,
  dir TEXT NOT NULL CHECK (dir IN ('受信','送信','資料')), client TEXT, contact TEXT, subject TEXT, body TEXT NOT NULL,
  UNIQUE (source, ref));
CREATE INDEX IF NOT EXISTS messages_client ON messages(client, at);
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY, client TEXT NOT NULL, title TEXT NOT NULL, issued_on TEXT, hours INTEGER, amount INTEGER NOT NULL,
  result TEXT NOT NULL DEFAULT '不明' CHECK (result IN ('提出中','受注','失注','不明')), url TEXT, note TEXT, UNIQUE (client, title));
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY, client TEXT, topic TEXT NOT NULL, rule TEXT NOT NULL, basis TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '案' CHECK (status IN ('案','確定','廃止')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY, client TEXT NOT NULL, kind TEXT NOT NULL, item_id INTEGER REFERENCES items(id), thread TEXT,
  body TEXT NOT NULL, sent TEXT, created_at TEXT NOT NULL, sent_at TEXT, reviewed INTEGER NOT NULL DEFAULT 0);`;

// 取り違えても困らないよう、値が英数記号のときだけ伏せる（「パスワードは別途」などは残す）
const SECRET = [
  /((?:パスワード|暗証番号|password|passwd|\bpwd?\b|secret|api[ _-]?key|APIキー|token|トークン)[^\S\n]*(?:[:：=]|は|is)[^\S\n]*)[\x21-\x7e]{4,}/gi,
  /((?:口座番号|個人番号|マイナンバー)[^\d\n]{0,6})\d[\d -]{5,14}/g,
  /()\b(?:sk-[\w-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_\w{20,}|xox[abprs]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)/g,
  /()-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
export function redact(s) {
  let n = 0;
  for (const re of SECRET) s = s.replace(re, (_, head) => { n++; return `${head}[伏せ字]`; });
  return [s, n];
}
// 引用行と、その直前の「〜 wrote:」を落とす。行間に書かれた返事は残る
export function unquote(s) {
  return s.replace(/\r\n?/g, '\n').replace(/^(?:On .+wrote:|\d{4}年.+[:：])\s*\n(?=\s*>)/gm, '').replace(/^\s*>.*(?:\n|$)/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}
const squash = (s) => s.replace(/\s+/g, '');
const clip = (s, n) => { const t = s.replace(/\n{2,}/g, '\n').trim(); return t.length > n ? `${t.slice(0, n)}…（以下略）` : t; };

export function openArchive({ db, root, o, args, fail, stamp, today, checkDate, amountOf, getItem, oneOf, KINDS, SOURCES }) {
  db.exec(SCHEMA);
  const clientsPath = process.env.SEC_CLIENTS || join(root, 'clients.json');
  const CLIENTS = existsSync(clientsPath) ? JSON.parse(readFileSync(clientsPath, 'utf8')) : [];
  const isolated = CLIENTS.filter((c) => c.isolate).map((c) => c.name);
  const canon = (v) => {
    if (!v) return null;
    const hit = CLIENTS.find((c) => c.name === v) ?? CLIENTS.find((c) => [c.name, ...c.alias].some((a) => v.includes(a)));
    return hit?.name ?? v;
  };
  const byMail = (contact) => {
    for (const [mail] of (contact ?? '').toLowerCase().matchAll(/[\w.+-]+@[\w.-]+/g)) {
      const host = mail.split('@')[1];
      const hit = CLIENTS.find((c) => c.mail.some((m) => (m.includes('@') ? m === mail : host === m || host.endsWith(`.${m}`))));
      if (hit) return hit.name;
    }
    return null;
  };
  // readFileSync(0) は、つないだ相手の出力が遅いと EAGAIN で落ちる
  const stdin = async () => {
    let s = '';
    if (!process.stdin.isTTY) for await (const chunk of process.stdin.setEncoding('utf8')) s += chunk;
    return s.trim() ? s : fail('本文を標準入力から渡してください');
  };
  const needClient = () => canon(o.client) ?? fail('--client は必須です');
  const one = (table, id) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(Number(id)) ?? fail(`${id} 番はありません`);
  const limit = (n) => { const v = Number(o.limit ?? n); return Number.isInteger(v) && v > 0 ? v : fail('--limit は1以上の整数です'); };
  const yen = (n) => `${n.toLocaleString('ja-JP')}円`;
  const lessonLine = (l) => `  学び${l.id}［${l.status}・${l.topic}・${l.client ?? '共通'}］${l.rule}\n      根拠: ${l.basis}`;
  const quoteLine = (q) => `  見積${q.id} ${q.issued_on ?? '日付不明'} ${q.client}「${q.title}」税別${yen(q.amount)}${q.hours ? `・${q.hours}時間` : ''} → ${q.result}${q.note ? `\n      ${q.note}` : ''}${q.url ? `\n      ${q.url}` : ''}`;
  const head = (m) => `番号${m.id} ${m.at} [${m.source}・${m.dir}] ${m.client ?? '顧客不明'}: ${m.subject ?? ''}`;
  function find(query, client, max) {
    const terms = query.split(/\s+/).filter(Boolean), where = [], p = [];
    for (const t of terms) { where.push("(body LIKE ? ESCAPE '\\' OR subject LIKE ? ESCAPE '\\')"); const v = `%${t.replace(/[\\%_]/g, '\\$&')}%`; p.push(v, v); }
    if (client) { where.push('client = ?'); p.push(client); }
    else if (isolated.length) { where.push(`(client IS NULL OR client NOT IN (${isolated.map(() => '?').join(',')}))`); p.push(...isolated); }
    return db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY at DESC LIMIT ?`).all(...p, max).map((m) => {
      const i = Math.max(0, m.body.toLowerCase().indexOf(terms[0].toLowerCase()));
      return `${head(m)}\n    …${m.body.slice(Math.max(0, i - 60), i + 140).replace(/\s+/g, ' ')}…`;
    });
  }
  function recordSent(d, text, at) {
    const same = squash(d.body) === squash(text);
    db.prepare('UPDATE drafts SET sent = ?, sent_at = ?, reviewed = ? WHERE id = ?').run(text, at, same ? 1 : 0, d.id);
    return same;
  }

  return {
    async import() {
      const rows = (await stdin()).split('\n').filter((l) => l.trim()).map((l, i) => {
        let m; try { m = JSON.parse(l); } catch { fail(`${i + 1}行目が JSON ではありません`); }
        for (const k of ['source', 'ref', 'at', 'dir', 'body']) if (typeof m[k] !== 'string' || !m[k].trim()) fail(`${i + 1}行目に ${k} がありません`);
        oneOf('source', m.source, [...SOURCES, '資料']); oneOf('dir', m.dir, ['受信', '送信', '資料']);
        if (!/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(m.at)) fail(`${i + 1}行目の at は YYYY-MM-DD HH:MM で指定してください`);
        return m;
      });
      // 資料は書き直されるので最新に差し替える。メールなどは最初の記録を残す
      const ins = db.prepare(`INSERT INTO messages (source, ref, thread, at, dir, client, contact, subject, body) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT (source, ref) DO UPDATE SET at = excluded.at, body = excluded.body WHERE excluded.dir = '資料' AND body <> excluded.body`);
      let added = 0, masked = 0, unknown = 0, matched = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const m of rows) {
          const [body, n1] = redact(m.dir === '資料' ? m.body.trim() : unquote(m.body)), [subject, n2] = redact(m.subject ?? '');
          const client = canon(m.client) ?? byMail(m.contact);
          if (!body || !ins.run(m.source, m.ref, m.thread ?? null, m.at, m.dir, client, m.contact ?? null, subject || null, body).changes) continue;
          added++; masked += n1 + n2; if (!client) unknown++;
          if (m.dir !== '送信' || !m.thread) continue;
          const d = db.prepare('SELECT * FROM drafts WHERE thread = ? AND sent IS NULL AND created_at <= ? ORDER BY id DESC LIMIT 1').get(m.thread, m.at.length > 10 ? m.at : `${m.at} 23:59`);
          if (d) { recordSent(d, body, m.at); matched++; }
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      console.log(`取り込み・更新 ${added}件 / 登録済み・本文なし ${rows.length - added}件 / 伏せ字 ${masked}か所 / 顧客不明 ${unknown}件 / 下書きとの照合 ${matched}件`);
    },
    search() {
      const q = args.join(' ').trim() || fail('検索する語を指定してください');
      const client = canon(o.client), hits = find(q, client, limit(10));
      console.log(hits.length ? hits.join('\n') : '該当なし');
      if (!client && isolated.length) console.log(`\n（${isolated.join('・')} は秘密保持のため除外。--client で指定したときだけ検索する）`);
    },
    read() { const m = one('messages', args[0]); console.log(`${head(m)}\n${m.contact ?? ''}\n\n${m.body}`); },
    learn() {
      for (const k of ['topic', 'rule', 'basis']) if (!o[k]) fail(`--${k} は必須です`);
      oneOf('topic', o.topic, TOPICS);
      const client = canon(o.client);
      const dup = db.prepare("SELECT * FROM lessons WHERE rule = ? AND client IS ? AND status <> '廃止'").get(o.rule, client);
      if (dup) { console.log(`登録済み\n${lessonLine(dup)}`); return; }
      const [rule] = redact(o.rule), [basis] = redact(o.basis);
      const r = db.prepare('INSERT INTO lessons (client, topic, rule, basis, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(client, o.topic, rule, basis, stamp(), stamp());
      console.log(`案として登録しました（オーナーが認めたら confirm ${r.lastInsertRowid}）\n${lessonLine(one('lessons', r.lastInsertRowid))}`);
    },
    lessons() {
      const client = canon(o.client);
      const rows = db.prepare(`SELECT * FROM lessons WHERE ${o.all ? '1' : "status <> '廃止'"} ${client ? 'AND (client IS NULL OR client = ?)' : ''} ORDER BY status DESC, topic, id`).all(...(client ? [client] : []));
      console.log(rows.length ? rows.map(lessonLine).join('\n') : '学びはまだありません');
    },
    confirm() { const l = one('lessons', args[0]); db.prepare("UPDATE lessons SET status = '確定', updated_at = ? WHERE id = ?").run(stamp(), l.id); console.log(`確定しました\n${lessonLine(one('lessons', l.id))}`); },
    retire() { const l = one('lessons', args[0]); db.prepare("UPDATE lessons SET status = '廃止', updated_at = ? WHERE id = ?").run(stamp(), l.id); console.log(`廃止しました\n${lessonLine(one('lessons', l.id))}`); },
    async draft() {
      const client = needClient();
      if (!o.kind) fail('--kind は必須です'); oneOf('kind', o.kind, KINDS);
      const item = o.item ? getItem(o.item).id : null, [body] = redact((await stdin()).trim());
      const r = db.prepare('INSERT INTO drafts (client, kind, item_id, thread, body, created_at) VALUES (?,?,?,?,?,?)').run(client, o.kind, item, o.ref ?? null, body, stamp());
      console.log(`下書き${r.lastInsertRowid} を残しました`);
    },
    async sent() { const d = one('drafts', args[0]); console.log(recordSent(d, redact(unquote(await stdin()))[0], stamp()) ? '下書きのまま送られました' : `直して送られました。review で違いを見て、学びの案を登録する（下書き${d.id}）`); },
    review() {
      const rows = db.prepare('SELECT * FROM drafts WHERE sent IS NOT NULL AND reviewed = 0 ORDER BY id').all();
      console.log(rows.length ? rows.map((d) => `下書き${d.id} ${d.client}［${d.kind}］${d.sent_at}\n--- 下書き\n${d.body}\n--- 実際に送った文\n${d.sent}`).join('\n\n') : '直された下書きはありません');
    },
    reviewed() { const d = one('drafts', args[0]); db.prepare('UPDATE drafts SET reviewed = 1 WHERE id = ?').run(d.id); console.log(`下書き${d.id} を確認済みにしました`); },
    quote() {
      const [sub, id, result] = args;
      if (sub === 'add') {
        const client = needClient(), amount = amountOf(o.amount) ?? fail('--amount（税別・円）は必須です');
        if (!o.title) fail('--title は必須です');
        if (o.hours !== undefined && !/^\d+$/.test(o.hours)) fail('--hours は整数で指定してください');
        const r = db.prepare('INSERT OR IGNORE INTO quotes (client, title, issued_on, hours, amount, url, note) VALUES (?,?,?,?,?,?,?)')
          .run(client, o.title, checkDate('since', o.since) ?? null, o.hours ? Number(o.hours) : null, amount, o.url ?? null, o.note ?? null);
        console.log(r.changes ? quoteLine(one('quotes', r.lastInsertRowid)) : '登録済み');
      } else if (sub === 'result') {
        const q = one('quotes', id); if (!result) fail('結果を指定してください'); oneOf('result', result, ['提出中', '受注', '失注', '不明']);
        db.prepare('UPDATE quotes SET result = ?, note = COALESCE(?, note) WHERE id = ?').run(result, o.note ?? null, q.id);
        console.log(quoteLine(one('quotes', q.id)));
      } else if (sub === 'list' || !sub) {
        const client = canon(o.client), rows = db.prepare(`SELECT * FROM quotes ${client ? 'WHERE client = ?' : ''} ORDER BY issued_on`).all(...(client ? [client] : []));
        console.log(rows.length ? rows.map(quoteLine).join('\n') : '該当なし');
      } else fail('quote は add / list / result です');
    },
    recall() {
      const client = needClient(); if (o.kind) oneOf('kind', o.kind, KINDS);
      const out = [`${client} への対応で参考にすること（${today()}）`], put = (t, rows) => rows.length && out.push(`\n■ ${t}\n${rows.join('\n')}`);
      const iso = CLIENTS.find((c) => c.name === client)?.isolate;
      if (iso) out.push(`注意: この顧客の情報は他の顧客の仕事に使わない（${iso}）`);
      const ls = db.prepare("SELECT * FROM lessons WHERE status <> '廃止' AND (client IS NULL OR client = ?) ORDER BY client IS NULL, id").all(client);
      put('確定した学び（従う）', ls.filter((l) => l.status === '確定').map(lessonLine));
      put('学びの案（オーナー未確認。使ったらそう伝える）', ls.filter((l) => l.status === '案').map(lessonLine));
      put('以前に直された下書き', db.prepare('SELECT * FROM drafts WHERE client = ? AND sent IS NOT NULL ORDER BY sent_at DESC').all(client).filter((d) => squash(d.body) !== squash(d.sent)).slice(0, 3)
        .map((d) => `  下書き${d.id}［${d.kind}］\n  - 下書き: ${clip(d.body, 400)}\n  - 送った文: ${clip(d.sent, 400)}`));
      if (o.kind === '見積') {
        const q = db.prepare('SELECT * FROM quotes ORDER BY issued_on DESC').all().filter((x) => x.client === client || !isolated.includes(x.client));
        put('この顧客への見積', q.filter((x) => x.client === client).map(quoteLine));
        put('他社への見積（社内の参考。社名・金額・内容を相手に書かない）', q.filter((x) => x.client !== client).map(quoteLine));
      }
      if (o.query) put(`「${o.query}」を含むやり取り`, find(o.query, client, limit(5)));
      put('直近のやり取り', db.prepare("SELECT * FROM messages WHERE client = ? AND dir <> '資料' ORDER BY at DESC LIMIT 5").all(client).map((m) => `${head(m)}\n${clip(m.body, 500)}`));
      put('過去の資料（read で全文）', db.prepare("SELECT * FROM messages WHERE client = ? AND dir = '資料' ORDER BY at DESC LIMIT 10").all(client).map((m) => `  ${head(m)}`));
      console.log(out.length > 1 ? out.join('\n') : `${out[0]}\nまだ記録がありません`);
    },
    stats() {
      for (const r of db.prepare('SELECT source, dir, COUNT(*) n, MIN(at) a, MAX(at) b FROM messages GROUP BY source, dir').all()) console.log(`やり取り ${r.source}・${r.dir}: ${r.n}件（${r.a}〜${r.b}）`);
      for (const [t, n] of [['quotes', '見積'], ['lessons', '学び'], ['drafts', '下書き']]) console.log(`${n}: ${db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n}件`);
    },
    forget() {
      const client = needClient(), tables = { drafts: '下書き', log: '履歴', items: '用件', messages: 'やり取り', quotes: '見積', lessons: '学び' };
      const itemLogs = "client = ?1 OR item_id IN (SELECT id FROM items WHERE client = ?1)", cond = { log: itemLogs, drafts: itemLogs };
      const count = Object.entries(tables).map(([t, n]) => [n, db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${cond[t] ?? 'client = ?1'}`).get(client).n]);
      console.log(`${client}: ${count.map(([n, c]) => `${n}${c}件`).join('・')}`);
      if (!o.yes) { console.log('まだ消していません。消すときは --yes を付ける（元に戻せない）'); return; }
      db.exec('BEGIN IMMEDIATE');
      try { for (const t of Object.keys(tables)) db.prepare(`DELETE FROM ${t} WHERE ${cond[t] ?? 'client = ?1'}`).run(client); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
      let old = []; try { old = readdirSync(join(root, 'backup')).filter((f) => f.endsWith('.db')); } catch { /* 控えなし */ }
      console.log(`消しました。控え ${old.length}個（backup/）と、元の Gmail・見積のファイルには残っています`);
    },
  };
}
