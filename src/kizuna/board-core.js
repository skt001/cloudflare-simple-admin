// 絆板 (kizuna) modernized onto Cloudflare Workers.
//
// Shape: the board is a set of files (subject.txt, dat/<key>.dat,
// kako/..., bbs.html, thread.html, CSS, setting.json) kept as chunked
// rows in D1. dat and subject.txt stay Shift_JIS byte strings, exactly
// as dedicated 2ch browsers expect; conversion happens only at the
// boundary (TextDecoder to read, @portable/charset to write).
// This module is the shared board core. The public Worker exposes the
// legacy 2ch endpoints, a JSON API, and an MCP endpoint for reading and
// posting only; management lives in the separate kizuna-admin Worker, which
// carries a copy of this file plus admin-ops.js (see scripts/sync-admin.mjs).

// Vendored @portable/charset: the package entry loses its initializer
// under Wrangler's bundler. See src/vendor/charset/README.md.
import { encode } from './vendor/charset/encode.js';
import { shiftJis } from './vendor/charset/shift_jis.js';
import { BBS_CSS, THREAD_CSS } from './defaults-css.js';

const CHUNK = 262144;
const RESERVED_BOARDS = new Set(['api', 'test', 'mcp']);

export class BoardError extends Error {}

// ---------- encoding ----------

const sjisDecoder = new TextDecoder('shift_jis');
export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder('utf-8');

export function sjisDecode(bytes) {
  return sjisDecoder.decode(bytes);
}

// Characters Shift_JIS cannot hold become numeric character references,
// so a post written in UTF-8 keeps its emoji visible in dat readers.
export function sjisEncode(text) {
  return encode(text, shiftJis, { unmappable: 'html' });
}

// For subject.txt, where a character reference would show literally.
export function sjisEncodePlain(text) {
  return encode(text, shiftJis, { unmappable: 'replace' });
}

export function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ---------- D1 file layer ----------

let schemaReady = null;
export function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch([
      env.DB.prepare(
        'CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, updated_at INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1)',
      ),
      env.DB.prepare(
        'CREATE TABLE IF NOT EXISTS chunks (path TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, idx))',
      ),
    ]).catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

export async function statFile(env, path) {
  const row = await env.DB.prepare(
    'SELECT path, size, updated_at, version FROM files WHERE path = ?',
  )
    .bind(path)
    .first();
  return row || null;
}

export async function readFile(env, path) {
  const meta = await statFile(env, path);
  if (!meta) return null;
  const { results } = await env.DB.prepare(
    'SELECT data FROM chunks WHERE path = ? ORDER BY idx',
  )
    .bind(path)
    .all();
  return {
    meta,
    bytes: concatBytes(results.map((r) => new Uint8Array(r.data))),
  };
}

export async function readFileRange(env, path, start, end) {
  const meta = await statFile(env, path);
  if (!meta) return null;
  const firstChunk = Math.floor(start / CHUNK);
  const lastChunk = Math.floor(end / CHUNK);
  const { results } = await env.DB.prepare(
    'SELECT idx, data FROM chunks WHERE path = ? AND idx BETWEEN ? AND ? ORDER BY idx',
  )
    .bind(path, firstChunk, lastChunk)
    .all();
  const whole = concatBytes(results.map((r) => new Uint8Array(r.data)));
  const offset = start - firstChunk * CHUNK;
  return { meta, bytes: whole.slice(offset, offset + (end - start + 1)) };
}

export async function listFiles(env, prefix) {
  const { results } = await env.DB.prepare(
    'SELECT path, size, updated_at, version FROM files WHERE path LIKE ? ORDER BY path',
  )
    .bind(prefix.replace(/[%_]/g, '\\$&') + '%')
    .all();
  return results;
}

export function writeFileStatements(env, path, bytes, now) {
  const stmts = [
    env.DB.prepare('DELETE FROM chunks WHERE path = ?').bind(path),
    env.DB.prepare(
      'INSERT INTO files (path, size, updated_at, version) VALUES (?, ?, ?, 1) ' +
        'ON CONFLICT(path) DO UPDATE SET size = excluded.size, updated_at = excluded.updated_at, version = files.version + 1',
    ).bind(path, bytes.length, now),
  ];
  for (let i = 0, idx = 0; i < bytes.length || idx === 0; i += CHUNK, idx++) {
    stmts.push(
      env.DB.prepare('INSERT INTO chunks (path, idx, data) VALUES (?, ?, ?)').bind(
        path,
        idx,
        bytes.slice(i, i + CHUNK),
      ),
    );
    if (i + CHUNK >= bytes.length) break;
  }
  return stmts;
}

export function deleteFileStatements(env, path) {
  return [
    env.DB.prepare('DELETE FROM chunks WHERE path = ?').bind(path),
    env.DB.prepare('DELETE FROM files WHERE path = ?').bind(path),
  ];
}

// ---------- board files ----------

export const DEFAULT_SETTING = {
  title: '掲示板',
  nanashi: '名無しさん',
  maxRes: 1000,
  maxSubject: 256,
  maxFrom: 128,
  maxMail: 256,
  maxMessage: 10240,
  bbsHtml:
    '<tr><td>[[no]]</td><td><a href="../test/read.cgi/[[bbs]]/[[key]]/">[[subject]]</a></td><td>[[rescount]]</td></tr>',
  threadHtml:
    '<dt id="res[[no]]">[[no]] 名前：<span class="name">[[FROM_String]]</span> 投稿日：<span class="date">[[date]]</span> <span class="url">[[mail]]</span></dt><dd id="mes[[no]]">[[MESSAGE]]</dd>',
};

export const DEFAULT_BBS_HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>[[title]]</title>
<link href="./bbs.css" rel="stylesheet">
</head>
<body>
<main>
<table id="board">
<tr><th id="no">No</th><th id="title">タイトル</th><th id="rescount">レス</th></tr>
[[threadlist]]
</table>
</main>
<form action="../test/bbs.cgi" method="POST" id="threadform" accept-charset="UTF-8">
<div class="formline"><label for="subject">題名</label><input id="subject" name="subject" type="text"></div>
<div class="formline"><label for="FROM">名前</label><input id="FROM" type="text" name="FROM" value="[[cookie_name]]">
<label for="mail">URL</label><input id="mail" type="text" name="mail" value="[[cookie_mail]]"></div>
<div class="formline"><textarea name="MESSAGE"></textarea></div>
<div class="formline"><input type="submit" name="submit" value="新規スレッド作成"></div>
<input type="text" name="url" value="" class="trap"><input type="password" name="password" value="" class="trap">
<input type="hidden" name="bbs" value="[[bbs]]">
<input type="hidden" name="charset" value="utf-8">
</form>
<style>.trap{display:none}</style>
</body>
</html>
`;

export const DEFAULT_THREAD_HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>[[subject]]</title>
<link href="[[URL]][[bbs]]/thread.css" rel="stylesheet">
</head>
<body>
<nav><a href="[[URL]][[bbs]]/">掲示板に戻る</a></nav>
<main>
<h1>[[subject]]</h1>
<dl id="thread">
[[thread]]
</dl>
</main>
<form action="[[URL]]test/bbs.cgi" method="POST" id="resform" class="[[readonly]]" accept-charset="UTF-8">
<input type="hidden" name="bbs" value="[[bbs]]">
<input type="hidden" name="key" value="[[key]]">
名前 <input type="text" name="FROM" value="[[cookie_name]]">
URL <input type="text" name="mail" value="[[cookie_mail]]"><br>
<textarea name="MESSAGE"></textarea><br>
<input type="submit" name="submit" value="書き込む">
<input type="text" name="url" value="" class="trap"><input type="password" name="password" value="" class="trap">
<input type="hidden" name="charset" value="utf-8">
</form>
<style>.trap{display:none}</style>
<script src="[[URL]]test/kizuna.js"></script>
</body>
</html>
`;

// Anchor popup, the original kizuna.js without jQuery.
export const KIZUNA_JS = `document.querySelectorAll('.anchor').forEach(function (a) {
  a.addEventListener('mouseenter', function () {
    var num = parseInt(a.textContent.replace('>>', ''), 10);
    var res = document.getElementById('res' + num);
    var mes = document.getElementById('mes' + num);
    if (!res || !mes) return;
    var pop = document.createElement('div');
    pop.className = 'popup';
    pop.innerHTML = '<div class="popupuser">' + res.innerHTML +
      '</div><div class="popupmessage">' + mes.innerHTML + '</div>';
    a.appendChild(pop);
  });
  a.addEventListener('mouseleave', function () {
    var pop = a.querySelector('.popup');
    if (pop) pop.remove();
  });
});
`;

export function validBoard(bbs) {
  return (
    typeof bbs === 'string' &&
    /^[a-zA-Z0-9_-]{1,32}$/.test(bbs) &&
    !RESERVED_BOARDS.has(bbs)
  );
}

export async function boardExists(env, bbs) {
  return (await statFile(env, `${bbs}/setting.json`)) !== null;
}

export async function getSetting(env, bbs) {
  const file = await readFile(env, `${bbs}/setting.json`);
  if (!file) return { ...DEFAULT_SETTING };
  try {
    return { ...DEFAULT_SETTING, ...JSON.parse(utf8Decoder.decode(file.bytes)) };
  } catch {
    return { ...DEFAULT_SETTING };
  }
}

export function parseSubject(bytes) {
  if (!bytes) return [];
  const entries = [];
  for (const line of sjisDecode(bytes).split('\n')) {
    const m = line.match(/^(\d+)\.dat<>(.*) \((\d+)\)$/);
    if (m) entries.push({ key: m[1], subject: m[2], rescount: Number(m[3]) });
  }
  return entries;
}

export function buildSubject(entries) {
  return sjisEncodePlain(
    entries.map((e) => `${e.key}.dat<>${e.subject} (${e.rescount})\n`).join(''),
  );
}

export function parseDat(bytes) {
  const posts = [];
  for (const line of sjisDecode(bytes).split('\n')) {
    if (!line) continue;
    const f = line.split('<>');
    posts.push({
      no: posts.length + 1,
      name: f[0] || '',
      mail: f[1] || '',
      date: f[2] || '',
      message: (f[3] || '').replace(/^ /, '').replace(/ $/, ''),
      subject: f[4] || '',
    });
  }
  return posts;
}

export function datLineBytes(name, mail, date, message, subject) {
  return sjisEncode(`${name}<>${mail}<>${date}<> ${message} <>${subject}\n`);
}

// ---------- field processing (ported from bbs.php) ----------

export function escapeField(s) {
  return s
    .replace(/[\r\n]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function generateName(raw, setting) {
  let name = escapeField(raw || '');
  name = name.replace(/★/g, '☆').replace(/◆/g, '◇').replace(/●/g, '○');
  if (!name) name = setting.nanashi;
  const m = name.match(/#(.+)$/);
  if (m) {
    // Modernized trip: SHA-256 instead of DES crypt, so trip identities
    // do not carry over from the PHP original.
    const digest = await crypto.subtle.digest('SHA-256', utf8Encoder.encode(m[1]));
    const b64 = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/[^a-zA-Z0-9./]/g, '.')
      .slice(0, 10);
    name = name.replace(/#(.+)$/, '') + ' ◆' + b64;
  }
  return name;
}

export function generateMail(raw) {
  return escapeField(raw || '').replace(/#.*/, '');
}

export function generateMessage(raw) {
  return (raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\t/g, '&nbsp;&nbsp;&nbsp;&nbsp;')
    .replace(/\n/g, '<br>');
}

export function generateDate(now) {
  const parts = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(now));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}/${p.month}/${p.day}(${p.weekday}) ${p.hour}:${p.minute}:${p.second}`;
}

function checkLength(label, value, max) {
  if (sjisEncodePlain(value || '').length > max) {
    throw new BoardError(`${label}が長すぎます`);
  }
}

// ---------- write operations (serialized per board) ----------

export async function opPost(env, { bbs, key, subject, from, mail, message }) {
  if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
    throw new BoardError('板がありません');
  }
  const setting = await getSetting(env, bbs);
  checkLength('題名', subject, setting.maxSubject);
  checkLength('名前', from, setting.maxFrom);
  checkLength('メール', mail, setting.maxMail);
  checkLength('本文', message, setting.maxMessage);
  if (!message) throw new BoardError('本文がありません');

  const name = await generateName(from, setting);
  const mailField = generateMail(mail);
  const body = generateMessage(message);
  const date = generateDate(Date.now());
  const now = Date.now();
  const subjectFile = await readFile(env, `${bbs}/subject.txt`);
  const entries = parseSubject(subjectFile ? subjectFile.bytes : null);

  if (!key) {
    if (!subject) throw new BoardError('題名がありません');
    const subjectField = escapeField(subject);
    let newKey = Math.floor(now / 1000);
    while (await statFile(env, `${bbs}/dat/${newKey}.dat`)) newKey++;
    const line = datLineBytes(name, mailField, date, body, subjectField);
    entries.unshift({ key: String(newKey), subject: subjectField, rescount: 1 });
    await env.DB.batch([
      ...writeFileStatements(env, `${bbs}/dat/${newKey}.dat`, line, now),
      ...writeFileStatements(env, `${bbs}/subject.txt`, buildSubject(entries), now),
    ]);
    return { bbs, key: String(newKey), no: 1, subject: subjectField };
  }

  if (!/^\d+$/.test(key)) throw new BoardError('スレッドキーが不正です');
  const datFile = await readFile(env, `${bbs}/dat/${key}.dat`);
  if (!datFile) throw new BoardError('スレッドがありません');
  const posts = parseDat(datFile.bytes);
  if (posts.length >= setting.maxRes) {
    throw new BoardError('このスレッドは上限に達しています');
  }
  if (posts.length && posts[posts.length - 1].message === body) {
    throw new BoardError('二重投稿です');
  }
  const line = datLineBytes(name, mailField, date, body, '');
  const entry = entries.find((e) => e.key === key);
  if (entry) {
    entry.rescount = posts.length + 1;
    // sage keeps the thread where it is; the PHP original always bumped.
    if ((mail || '').trim().toLowerCase() !== 'sage') {
      entries.splice(entries.indexOf(entry), 1);
      entries.unshift(entry);
    }
  } else {
    entries.unshift({
      key,
      subject: posts[0] ? posts[0].subject : '',
      rescount: posts.length + 1,
    });
  }
  await env.DB.batch([
    ...writeFileStatements(
      env,
      `${bbs}/dat/${key}.dat`,
      concatBytes([datFile.bytes, line]),
      now,
    ),
    ...writeFileStatements(env, `${bbs}/subject.txt`, buildSubject(entries), now),
  ]);
  return { bbs, key, no: posts.length + 1, subject: entry ? entry.subject : '' };
}

const WRITE_OPS = { post: opPost };

// One Durable Object per board serializes writes, so dat appends and
// subject.txt rewrites never interleave.
export class BoardWriter {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const { op, args } = await request.json();
    return this.ctx.blockConcurrencyWhile(async () => {
      await ensureSchema(this.env);
      try {
        const result = await WRITE_OPS[op](this.env, args);
        return Response.json({ ok: true, result });
      } catch (e) {
        if (e instanceof BoardError) {
          return Response.json({ ok: false, error: e.message }, { status: 400 });
        }
        throw e;
      }
    });
  }
}

export async function runWrite(env, bbs, op, args) {
  if (!env.BOARD_WRITER) {
    await ensureSchema(env);
    return WRITE_OPS[op](env, args);
  }
  const stub = env.BOARD_WRITER.get(env.BOARD_WRITER.idFromName(bbs || 'global'));
  const res = await stub.fetch('https://writer/', {
    method: 'POST',
    body: JSON.stringify({ op, args }),
  });
  const data = await res.json();
  if (!data.ok) throw new BoardError(data.error);
  return data.result;
}

// ---------- read helpers ----------

export async function listBoards(env) {
  const files = await listFiles(env, '');
  const boards = new Set();
  for (const f of files) {
    const m = f.path.match(/^([^/]+)\/setting\.json$/);
    if (m) boards.add(m[1]);
  }
  const out = [];
  for (const bbs of [...boards].sort()) {
    const setting = await getSetting(env, bbs);
    const subjectFile = await readFile(env, `${bbs}/subject.txt`);
    out.push({
      bbs,
      title: setting.title,
      threads: parseSubject(subjectFile ? subjectFile.bytes : null).length,
    });
  }
  return out;
}

export async function getThreads(env, bbs) {
  const subjectFile = await readFile(env, `${bbs}/subject.txt`);
  return parseSubject(subjectFile ? subjectFile.bytes : null);
}

export async function getThread(env, bbs, key) {
  let file = await readFile(env, `${bbs}/dat/${key}.dat`);
  let archived = false;
  if (!file) {
    file = await readFile(
      env,
      `${bbs}/kako/${key.slice(0, 4)}/${key.slice(0, 5)}/${key}.dat`,
    );
    archived = !!file;
  }
  if (!file) return null;
  const posts = parseDat(file.bytes);
  return {
    bbs,
    key,
    subject: posts[0] ? posts[0].subject : '',
    rescount: posts.length,
    archived,
    posts,
  };
}

export async function searchPosts(env, bbs, q) {
  const dats = (await listFiles(env, `${bbs}/dat/`)).filter((f) =>
    /\/dat\/\d+\.dat$/.test(f.path),
  );
  const hits = [];
  for (const f of dats) {
    const key = f.path.match(/(\d+)\.dat$/)[1];
    const file = await readFile(env, f.path);
    for (const p of parseDat(file.bytes)) {
      if (
        p.subject.includes(q) ||
        p.name.includes(q) ||
        p.message.includes(q)
      ) {
        hits.push({ bbs, key, no: p.no, name: p.name, date: p.date, message: p.message });
        if (hits.length >= 100) return hits;
      }
    }
  }
  return hits;
}

