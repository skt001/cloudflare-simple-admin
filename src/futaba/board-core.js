// futaba board core: file layer, log/tree handling, posting, rendering.
//
// A board is a file set, as in the original futaba.php directory:
//   <bbs>/img.log, <bbs>/tree.log, <bbs>/src/<tim>.<ext>,
//   <bbs>/thumb/<tim>s.jpg, <bbs>/futaba.htm, <bbs>/<page>.htm,
//   <bbs>/setting.json
// Physically the files live as chunked rows in D1. img.log lines keep the
// original comma-separated field order; text is UTF-8.
//
// This module is the shared board core. The public Worker exposes the
// legacy endpoints, a JSON API, and an MCP endpoint for reading, posting,
// and delete-key removal only; management lives in the separate
// futaba-admin Worker, which carries a copy of this file plus
// admin-ops.js (see scripts/sync-admin.mjs).

export class BoardError extends Error {}

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder();

// ---------- D1 file layer ----------

const CHUNK = 262144;
let schemaReady = false;

export async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, updated_at INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1)',
    ),
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS chunks (path TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, idx))',
    ),
  ]);
  schemaReady = true;
}

export async function statFile(env, path) {
  return env.DB.prepare('SELECT path, size, updated_at, version FROM files WHERE path = ?')
    .bind(path).first();
}

export function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export async function readFile(env, path) {
  const stat = await statFile(env, path);
  if (!stat) return null;
  const { results } = await env.DB.prepare(
    'SELECT data FROM chunks WHERE path = ? ORDER BY idx',
  ).bind(path).all();
  const bytes = concatBytes(results.map((r) => new Uint8Array(r.data)));
  return { ...stat, bytes };
}

export async function readFileRange(env, path, start, end) {
  const stat = await statFile(env, path);
  if (!stat) return null;
  const first = Math.floor(start / CHUNK);
  const last = Math.floor(end / CHUNK);
  const { results } = await env.DB.prepare(
    'SELECT idx, data FROM chunks WHERE path = ? AND idx >= ? AND idx <= ? ORDER BY idx',
  ).bind(path, first, last).all();
  const bytes = concatBytes(results.map((r) => new Uint8Array(r.data)));
  const offset = start - first * CHUNK;
  return { ...stat, bytes: bytes.slice(offset, offset + (end - start + 1)) };
}

export async function listFiles(env, prefix = '') {
  const { results } = await env.DB.prepare(
    'SELECT path, size, updated_at, version FROM files WHERE path LIKE ? ORDER BY path',
  ).bind(prefix.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_') + '%').all();
  return results;
}

export function writeFileStatements(env, path, bytes, now) {
  const stmts = [
    env.DB.prepare('DELETE FROM chunks WHERE path = ?').bind(path),
    env.DB.prepare(
      `INSERT INTO files (path, size, updated_at, version) VALUES (?, ?, ?, 1)
       ON CONFLICT(path) DO UPDATE SET size = excluded.size,
         updated_at = excluded.updated_at, version = files.version + 1`,
    ).bind(path, bytes.length, now),
  ];
  for (let i = 0, idx = 0; ; i += CHUNK, idx++) {
    stmts.push(
      env.DB.prepare('INSERT INTO chunks (path, idx, data) VALUES (?, ?, ?)')
        .bind(path, idx, bytes.slice(i, i + CHUNK)),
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
  title: '画像掲示板',
  home: '../',
  maxKb: 500,
  maxW: 250,
  maxH: 250,
  pageDef: 5,
  logMax: 500,
  reCol: '789922',
  renzoku: 5,
  renzoku2: 10,
  maxRes: 30,
  dispId: 0,
  idSeed: '',
  resImg: 0,
  useThumb: 1,
  brCheck: 15,
  badString: [],
  badFile: [],
};

export function validBoard(bbs) {
  return typeof bbs === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(bbs);
}

export async function boardExists(env, bbs) {
  return !!(await statFile(env, `${bbs}/setting.json`));
}

export async function getSetting(env, bbs) {
  const file = await readFile(env, `${bbs}/setting.json`);
  let setting = {};
  if (file) {
    try { setting = JSON.parse(utf8Decoder.decode(file.bytes)); } catch {}
  }
  return { ...DEFAULT_SETTING, ...setting };
}

export async function listBoards(env) {
  const files = await listFiles(env, '');
  const boards = [];
  for (const f of files) {
    const m = f.path.match(/^([^/]+)\/setting\.json$/);
    if (!m) continue;
    const setting = await getSetting(env, m[1]);
    const tree = await readTree(env, m[1]);
    boards.push({ bbs: m[1], title: setting.title, threads: tree.length });
  }
  return boards;
}

// img.log: no,now,name,email,sub,com,url,host,pwd,ext,w,h,tim,chk,
// Newest post first. com holds <br> markup as in the original.
export function parseLog(bytes) {
  if (!bytes) return [];
  const posts = [];
  for (const line of utf8Decoder.decode(bytes).split('\n')) {
    if (!line) continue;
    const f = line.split(',');
    posts.push({
      no: Number(f[0]), now: f[1] || '', name: f[2] || '', email: f[3] || '',
      sub: f[4] || '', com: f[5] || '', url: f[6] || '', host: f[7] || '',
      pwd: f[8] || '', ext: f[9] || '', w: f[10] || '', h: f[11] || '',
      tim: f[12] || '', chk: f[13] || '',
    });
  }
  return posts;
}

export function buildLog(posts) {
  return utf8Encoder.encode(posts.map((p) => [
    p.no, p.now, p.name, p.email, p.sub, p.com, p.url, p.host, p.pwd,
    p.ext, p.w, p.h, p.tim, p.chk, '',
  ].join(',')).join('\n') + (posts.length ? '\n' : ''));
}

// tree.log: one line per thread, "opNo,resNo,resNo,...", bumped first.
export function parseTree(bytes) {
  if (!bytes) return [];
  return utf8Decoder.decode(bytes).split('\n')
    .filter((line) => line.trim())
    .map((line) => line.split(',').map(Number).filter((n) => n > 0))
    .filter((tree) => tree.length);
}

export function buildTree(tree) {
  return utf8Encoder.encode(tree.map((t) => t.join(',')).join('\n') + (tree.length ? '\n' : ''));
}

export async function readLog(env, bbs) {
  const file = await readFile(env, `${bbs}/img.log`);
  return parseLog(file ? file.bytes : null);
}

export async function readTree(env, bbs) {
  const file = await readFile(env, `${bbs}/tree.log`);
  return parseTree(file ? file.bytes : null);
}

// ---------- field processing ----------

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// CleanStr: trim, escape tags (unless admin), commas become entities so
// the log line format survives.
export function cleanStr(str, admin = false) {
  let s = String(str ?? '').trim();
  if (!admin) {
    s = s.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;').replaceAll('"', '&quot;')
      .replaceAll('&amp;', '&');
  }
  return s.replaceAll(',', '&#44;');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', utf8Encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function pwdHash(pwd) {
  return (await sha256Hex(String(pwd))).slice(2, 10);
}

async function tripOf(cap) {
  const digest = await crypto.subtle.digest('SHA-256', utf8Encoder.encode(cap));
  const bytes = new Uint8Array(digest).slice(0, 8);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll('+', '.').replaceAll('=', '').slice(0, 10);
}

export async function generateName(rawName, admin = false) {
  let name = String(rawName ?? '').replaceAll('◆', '◇').replace(/[\r\n]/g, '');
  name = name.replaceAll('管理', '"管理"').replaceAll('削除', '"削除"');
  const m = /(#|＃)(.*)/.exec(name);
  let trip = '';
  if (m) {
    const cap = m[2].replaceAll('&amp;', '&').replaceAll('&#44;', ',');
    name = name.replace(/(#|＃)(.*)/, '');
    trip = `</b>◆${await tripOf(cap)}<b>`;
  }
  name = cleanStr(name, admin);
  if (!name && !trip) name = '名無し';
  return name + trip;
}

export function formatNow(timeMs, setting, ipHash = '') {
  const d = new Date(timeMs + 9 * 60 * 60 * 1000);
  const youbi = ['日', '月', '火', '水', '木', '金', '土'][d.getUTCDay()];
  const pad = (n) => String(n).padStart(2, '0');
  let now = `${String(d.getUTCFullYear()).slice(2)}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}(${youbi})${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return now;
}

export async function idSuffix(setting, email, ip, timeMs) {
  if (!setting.dispId) return '';
  if (email && setting.dispId === 1) return ' ID:???';
  const d = new Date(timeMs + 9 * 60 * 60 * 1000);
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const hash = await sha256Hex(`${ip}${setting.idSeed}${ymd}`);
  return ` ID:${hash.slice(0, 8)}`;
}

export function generateCom(rawCom, setting, admin = false) {
  let com = cleanStr(rawCom, admin);
  com = com.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  com = com.replace(/\n((　| )*\n){3,}/g, '\n');
  if (!setting.brCheck || (com.match(/\n/g) || []).length < setting.brCheck) {
    com = com.replaceAll('\n', '<br>');
  }
  return com.replaceAll('\n', '');
}

// ---------- image headers ----------

export function imageInfo(bytes) {
  if (bytes.length >= 10 && utf8Decoder.decode(bytes.slice(0, 3)) === 'GIF') {
    return { ext: '.gif', w: bytes[6] | (bytes[7] << 8), h: bytes[8] | (bytes[9] << 8) };
  }
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { ext: '.png', w: view.getUint32(16), h: view.getUint32(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1];
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          ext: '.jpg',
          h: (bytes[i + 5] << 8) | bytes[i + 6],
          w: (bytes[i + 7] << 8) | bytes[i + 8],
        };
      }
      i += 2 + len;
    }
    return { ext: '.jpg', w: 0, h: 0 };
  }
  return null;
}

export async function imageHash(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- rendering ----------

function head(setting) {
  return `<html><head>
<meta charset="utf-8">
<style>
body,tr,td,th { font-size:12pt }
a:hover { color:#DD0000; }
span { font-size:20pt }
small { font-size:10pt }
</style>
<title>${escapeHtml(setting.title)}</title>
<script>
function l(){var P=getCookie("pwdc"),N=getCookie("namec");for(var i=0;i<document.forms.length;i++){var f=document.forms[i];if(f.pwd)f.pwd.value=P;if(f.name)f.name.value=N;}}
function getCookie(key){var m=document.cookie.match(new RegExp("(?:^|; )"+key+"=([^;]*)"));return m?decodeURIComponent(m[1]):"";}
onload=l;
</script>
</head>
<body bgcolor="#FFFFEE" text="#800000" link="#0000EE" vlink="#0000EE">
<p align=right>
[<a href="${escapeHtml(setting.home)}" target="_top">ホーム</a>]
<p align=center>
<font color="#800000" size=5>
<b><span>${escapeHtml(setting.title)}</span></b></font>
<hr width="90%" size=1>
`;
}

function foot() {
  return `
<center>
<small><!-- GazouBBS v3.0 --><!-- ふたば改0.8 -->
- <a href="https://www.2chan.net/script/" target="_top">futaba.php</a> + <a href="https://github.com/skt001/cloudflare/tree/main/futaba" target="_top">futaba worker</a> -
</small>
</center>
</body></html>`;
}

function formHtml(setting, resno, admin = false) {
  let msg = '';
  if (resno) {
    msg += '[<a href="futaba.htm">掲示板に戻る</a>]\n';
    msg += '<table width="100%"><tr><th bgcolor="#e04000">\n';
    msg += '<font color="#FFFFFF">レス送信モード</font>\n';
    msg += '</th></tr></table>\n';
  }
  if (admin) msg = '<h4>タグがつかえます</h4>';
  let dat = msg + `<center>
<form action="futaba.php" method="POST" enctype="multipart/form-data">
<input type="hidden" name="mode" value="regist">
<input type="hidden" name="MAX_FILE_SIZE" value="${setting.maxKb * 1024}">
`;
  if (resno) dat += `<input type="hidden" name="resto" value="${resno}">\n`;
  dat += `<table cellpadding="1" cellspacing="1">
<tr><td bgcolor="#eeaa88"><b>おなまえ</b></td><td><input type="text" name="name" size="28"></td></tr>
<tr><td bgcolor="#eeaa88"><b>E-mail</b></td><td><input type="text" name="email" size="28"></td></tr>
<tr><td bgcolor="#eeaa88"><b>題　　名</b></td><td><input type="text" name="sub" size="35">
<input type="submit" value="送信する"></td></tr>
<tr><td bgcolor="#eeaa88"><b>コメント</b></td><td><textarea name="com" cols="48" rows="4" wrap="soft"></textarea></td></tr>
`;
  if (setting.resImg || !resno) {
    dat += `<tr><td bgcolor="#eeaa88"><b>添付File</b></td>
<td><input type="file" name="upfile" size="35">
[<label><input type="checkbox" name="textonly" value="on">画像なし</label>]</td></tr>
`;
  }
  dat += `<tr><td bgcolor="#eeaa88"><b>削除キー</b></td><td><input type="password" name="pwd" size="8" maxlength="8" value=""><small>(記事の削除用。英数字で8文字以内)</small></td></tr>
<tr><td colspan="2">
<small>
<li>添付可能ファイル：GIF, JPG, PNG ブラウザによっては正常に添付できないことがあります。
<li>最大投稿データ量は ${setting.maxKb} KB までです。sage機能付き。
<li>画像は横 ${setting.maxW}ピクセル、縦 ${setting.maxH}ピクセルを超えると縮小表示されます。
</small></td></tr></table></form></center><hr>`;
  return dat;
}

function autoLink(com) {
  return com.replace(
    /(https?|ftp|news)(:\/\/[a-zA-Z0-9+$;?.%,!#~*/:@&=_-]+)/g,
    '<a href="$1$2" target="_blank">$1$2</a>',
  );
}

function renderCom(com, setting) {
  const linked = autoLink(com);
  return linked.replace(
    /(^|>)(&gt;[^<]*)/g,
    `$1<font color="#${setting.reCol}">$2</font>`,
  );
}

async function imageTag(env, bbs, post, reply) {
  if (!post.ext) return '';
  const stat = await statFile(env, `${bbs}/src/${post.tim}${post.ext}`);
  if (!stat) return '';
  const src = `src/${post.tim}${post.ext}`;
  const thumb = await statFile(env, `${bbs}/thumb/${post.tim}s.jpg`);
  let imgsrc;
  if (post.w && post.h) {
    if (thumb) {
      const note = reply ? 'サムネイル表示' : 'サムネイルを表示しています.クリックすると元のサイズを表示します.';
      imgsrc = `<small>${note}</small><br><a href="${src}" target="_blank"><img src="thumb/${post.tim}s.jpg" border="0" align="left" width="${post.w}" height="${post.h}" hspace="20" alt="${stat.size} B"></a>`;
    } else {
      imgsrc = `<a href="${src}" target="_blank"><img src="${src}" border="0" align="left" width="${post.w}" height="${post.h}" hspace="20" alt="${stat.size} B"></a>`;
    }
  } else {
    imgsrc = `<a href="${src}" target="_blank"><img src="${src}" border="0" align="left" hspace="20" alt="${stat.size} B"></a>`;
  }
  if (reply) return `<br> &nbsp; &nbsp; <a href="${src}" target="_blank">${post.tim}${post.ext}</a>-(${stat.size} B) ${imgsrc}`;
  return `画像タイトル：<a href="${src}" target="_blank">${post.tim}${post.ext}</a>-(${stat.size} B)<br>${imgsrc}`;
}

async function renderThread(env, bbs, setting, posts, treeline, resno, logIndex) {
  let dat = '';
  const op = posts.get(treeline[0]);
  if (!op) return dat;
  let name = op.name;
  if (op.email) name = `<a href="mailto:${op.email}">${name}</a>`;
  dat += await imageTag(env, bbs, op, false);
  dat += `<input type="checkbox" name="${op.no}" value="delete"><font color="#cc1105" size="+1"><b>${op.sub}</b></font> \n`;
  dat += `Name <font color="#117743"><b>${name}</b></font> ${op.now} No.${op.no} &nbsp; \n`;
  if (!resno) dat += `[<a href="futaba.php?res=${op.no}">返信</a>]`;
  dat += `\n<blockquote>${renderCom(op.com, setting)}</blockquote>`;
  if (logIndex.get(op.no) >= setting.logMax * 0.95) {
    dat += '<font color="#f00000"><b>このスレは古いので、もうすぐ消えます。</b></font><br>\n';
  }
  let s = 1;
  if (!resno) {
    s = treeline.length - 10;
    if (s < 1) s = 1;
    else if (s > 1) {
      dat += `<font color="#707070">レス${s - 1}件省略。全て読むには返信ボタンを押してください。</font><br>\n`;
    }
  }
  for (let k = s; k < treeline.length; k++) {
    const post = posts.get(treeline[k]);
    if (!post) continue;
    let rname = post.name;
    if (post.email) rname = `<a href="mailto:${post.email}">${rname}</a>`;
    const imgsrc = await imageTag(env, bbs, post, true);
    dat += '<table border="0"><tr><td nowrap align="right" valign="top">…</td><td bgcolor="#F0E0D6" nowrap>\n';
    dat += `<input type="checkbox" name="${post.no}" value="delete"><font color="#cc1105" size="+1"><b>${post.sub}</b></font> \n`;
    dat += `Name <font color="#117743"><b>${rname}</b></font> ${post.now} No.${post.no} &nbsp; \n`;
    dat += `${imgsrc}<blockquote>${renderCom(post.com, setting)}</blockquote>`;
    dat += '</td></tr></table>\n';
  }
  dat += '<br clear="left"><hr>\n';
  return dat;
}

const DELETE_FORM = `<table align="right"><tr><td nowrap align="center">
<input type="hidden" name="mode" value="usrdel">【記事削除】[<input type="checkbox" name="onlyimgdel" value="on">画像だけ消す]<br>
削除キー<input type="password" name="pwd" size="8" maxlength="8" value="">
<input type="submit" value="削除"></form></td></tr></table>`;

export async function renderPage(env, bbs, setting, posts, tree, page, logIndex) {
  const st = page * setting.pageDef;
  let dat = head(setting) + formHtml(setting, 0);
  dat += '<form action="futaba.php" method="POST">';
  for (let i = st; i < st + setting.pageDef && i < tree.length; i++) {
    dat += await renderThread(env, bbs, setting, posts, tree[i], 0, logIndex);
  }
  dat += DELETE_FORM;
  const prev = st - setting.pageDef;
  const next = st + setting.pageDef;
  dat += '<table align="left" border="1"><tr>';
  if (prev >= 0) {
    dat += `<form action="${prev === 0 ? 'futaba.htm' : `${prev / setting.pageDef}.htm`}" method="get"><td>`;
    dat += '<input type="submit" value="前のページ"></td></form>';
  } else {
    dat += '<td>最初のページ</td>';
  }
  dat += '<td>';
  for (let i = 0; i < tree.length; i += setting.pageDef) {
    const n = i / setting.pageDef;
    if (st === i) dat += `[<b>${n}</b>] `;
    else if (i === 0) dat += '[<a href="futaba.htm">0</a>] ';
    else dat += `[<a href="${n}.htm">${n}</a>] `;
  }
  dat += '</td>';
  if (tree.length > next) {
    dat += `<form action="${next / setting.pageDef}.htm" method="get"><td>`;
    dat += '<input type="submit" value="次のページ"></td></form>';
  } else {
    dat += '<td>最後のページ</td>';
  }
  dat += '</tr></table><br clear="all">\n';
  dat += foot();
  return dat;
}

export async function renderResPage(env, bbs, setting, posts, tree, resno, logIndex) {
  const treeline = tree.find((t) => t[0] === resno);
  if (!treeline) throw new BoardError('該当記事がみつかりません');
  let dat = head(setting) + formHtml(setting, resno);
  dat += '<form action="futaba.php" method="POST">';
  dat += await renderThread(env, bbs, setting, posts, treeline, resno, logIndex);
  dat += DELETE_FORM + foot();
  return dat;
}

// Regenerate the static HTML cache files, as updatelog() did.
export async function rebuildPages(env, bbs, setting, log, tree, now) {
  const posts = new Map(log.map((p) => [p.no, p]));
  const logIndex = new Map(log.map((p, i) => [p.no, i]));
  const pages = Math.max(1, Math.ceil(tree.length / setting.pageDef));
  const stmts = [];
  for (let page = 0; page < pages; page++) {
    const html = await renderPage(env, bbs, setting, posts, tree, page, logIndex);
    const path = page === 0 ? `${bbs}/futaba.htm` : `${bbs}/${page}.htm`;
    stmts.push(...writeFileStatements(env, path, utf8Encoder.encode(html), now));
  }
  // Remove stale page files beyond the current page count.
  const existing = await listFiles(env, `${bbs}/`);
  for (const f of existing) {
    const m = f.path.match(new RegExp(`^${bbs}/(\\d+)\\.htm$`));
    if (m && Number(m[1]) >= pages) stmts.push(...deleteFileStatements(env, f.path));
  }
  return stmts;
}

// Thumbnail via the Images binding, as thumb() did with GD. Failure
// (no binding, quota, bad image) falls back to scaled display.
export async function makeThumb(env, setting, image) {
  if (!setting.useThumb || !env.IMAGES) return null;
  try {
    const work = (async () => {
      const result = await env.IMAGES
        .input(new Response(image.bytes).body)
        .transform({ width: setting.maxW, height: setting.maxH, fit: 'scale-down' })
        .output({ format: 'image/jpeg', quality: 60, anim: false });
      return new Uint8Array(await result.response().arrayBuffer());
    })();
    const bytes = await Promise.race([
      work,
      new Promise((resolve) => setTimeout(() => resolve(null), 10000)),
    ]);
    return bytes && bytes.length ? bytes : null;
  } catch (e) {
    console.error('thumbnail failed:', e && e.message);
    return null;
  }
}

// ---------- posting ----------

function byteLen(s) {
  return utf8Encoder.encode(String(s ?? '')).length;
}

// args: {bbs, resto, name, email, sub, com, pwd, textonly,
//        image: {bytes, name} | null, ip, admin}
// ctx: {recent: [{key, com, time, hasImage}]} for continuous-post checks,
// maintained by the board Durable Object.
export async function opPost(env, args, ctx = {}) {
  const { bbs } = args;
  if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
    throw new BoardError('板がありません');
  }
  const setting = await getSetting(env, bbs);
  const admin = !!args.admin;
  const resto = Number(args.resto || 0);
  const now = Date.now();
  const tim = `${Math.floor(now / 1000)}${String(now % 1000).padStart(3, '0')}`;

  let image = null;
  if (args.image && args.image.bytes && args.image.bytes.length) {
    const bytes = args.image.bytes;
    if (bytes.length > setting.maxKb * 1024) {
      throw new BoardError('アップロードに失敗しました<br>ファイルが大きすぎます');
    }
    const info = imageInfo(bytes);
    if (!info) {
      throw new BoardError('アップロードに失敗しました<br>画像ファイル以外は受け付けません');
    }
    const chk = await imageHash(bytes);
    for (const bad of setting.badFile || []) {
      if (chk.startsWith(bad)) {
        throw new BoardError('アップロードに失敗しました<br>同じ画像がありました');
      }
    }
    let { w, h } = info;
    if (w > setting.maxW || h > setting.maxH) {
      const key = Math.min(setting.maxW / w, setting.maxH / h);
      w = Math.ceil(w * key);
      h = Math.ceil(h * key);
    }
    image = { bytes, ext: info.ext, w, h, chk };
  }

  const rawName = String(args.name ?? '');
  const rawEmail = String(args.email ?? '');
  const rawSub = String(args.sub ?? '');
  const rawCom = String(args.com ?? '');
  for (const bad of setting.badString || []) {
    if (bad && (rawCom.includes(bad) || rawSub.includes(bad) ||
        rawName.includes(bad) || rawEmail.includes(bad))) {
      throw new BoardError('拒絶されました(str)');
    }
  }
  const blank = (s) => !s || /^[ 　\t]*$/.test(s);
  if (!resto && !args.textonly && !image && !admin) {
    throw new BoardError('画像がありません');
  }
  if (blank(rawCom) && !image) throw new BoardError('何か書いて下さい');
  if (byteLen(rawCom) > 1000) throw new BoardError('本文が長すぎますっ！');
  if (byteLen(rawName) > 100) throw new BoardError('本文が長すぎますっ！');
  if (byteLen(rawEmail) > 100) throw new BoardError('本文が長すぎますっ！');
  if (byteLen(rawSub) > 100) throw new BoardError('本文が長すぎますっ！');

  let pwd = String(args.pwd ?? '');
  if (!pwd) pwd = String(Math.floor(Math.random() * 1e8)).padStart(8, '0').slice(0, 8);
  const pass = await pwdHash(pwd);

  const email = cleanStr(rawEmail, admin).replace(/[\r\n]/g, '');
  const sub = cleanStr(rawSub, admin).replace(/[\r\n]/g, '') || '無題';
  const com = generateCom(rawCom, setting, admin) || '本文なし';
  const name = await generateName(rawName, admin);
  const nowText = formatNow(now, setting) +
    (await idSuffix(setting, email, args.ip || '', now));

  // Continuous-post checks against recent posts from the same identity.
  const identity = `${args.ip || ''}|${pass}`;
  for (const r of ctx.recent || []) {
    if (r.identity !== identity && r.pwdHash !== pass) continue;
    const ageSec = (now - r.time) / 1000;
    if (setting.renzoku && ageSec < setting.renzoku) {
      throw new BoardError('連続投稿はもうしばらく時間を置いてからお願い致します');
    }
    if (setting.renzoku && image && ageSec < setting.renzoku2) {
      throw new BoardError('画像連続投稿はもうしばらく時間を置いてからお願い致します');
    }
    if (setting.renzoku && !image && com === r.com) {
      throw new BoardError('連続投稿はもうしばらく時間を置いてからお願い致します');
    }
  }

  let log = await readLog(env, bbs);
  let tree = await readTree(env, bbs);

  if (image) {
    for (const p of log.slice(0, 200)) {
      if (p.chk && p.chk === image.chk &&
          (await statFile(env, `${bbs}/src/${p.tim}${p.ext}`))) {
        throw new BoardError('アップロードに失敗しました<br>同じ画像があります');
      }
    }
  }

  const no = (log.length ? log[0].no : 0) + 1;
  const post = {
    no, now: nowText, name, email, sub, com, url: '', host: '', pwd: pass,
    ext: image ? image.ext : '', w: image ? String(image.w) : '',
    h: image ? String(image.h) : '', tim, chk: image ? image.chk : '',
  };

  // Tree update with age/sage and forced sage past maxRes.
  if (resto) {
    const idx = tree.findIndex((t) => t[0] === resto);
    if (idx < 0) throw new BoardError('スレッドがありません');
    tree[idx] = [...tree[idx], no];
    const sage = /sage/i.test(email) || tree[idx].length > setting.maxRes;
    if (!sage) {
      const [line] = tree.splice(idx, 1);
      tree.unshift(line);
    }
  } else {
    tree.unshift([no]);
  }
  log.unshift(post);

  // Prune past logMax, oldest first, with their images.
  const stmts = [];
  if (log.length >= setting.logMax) {
    const pruned = log.splice(setting.logMax - 1);
    const prunedNos = new Set(pruned.map((p) => p.no));
    for (const p of pruned) {
      if (p.ext) {
        stmts.push(...deleteFileStatements(env, `${bbs}/src/${p.tim}${p.ext}`));
        stmts.push(...deleteFileStatements(env, `${bbs}/thumb/${p.tim}s.jpg`));
      }
    }
    tree = tree
      .map((t) => t.filter((n) => !prunedNos.has(n)))
      .filter((t) => t.length);
  }
  const logNos = new Set(log.map((p) => p.no));
  tree = tree.map((t) => t.filter((n) => logNos.has(n))).filter((t) => t.length);

  if (image) {
    stmts.push(...writeFileStatements(
      env, `${bbs}/src/${tim}${image.ext}`, image.bytes, now));
    const thumb = args.thumb ||
      (env.BOARD_WRITER ? null : await makeThumb(env, setting, image));
    if (thumb) {
      stmts.push(...writeFileStatements(
        env, `${bbs}/thumb/${tim}s.jpg`, thumb, now));
    }
  }
  stmts.push(...writeFileStatements(env, `${bbs}/img.log`, buildLog(log), now));
  stmts.push(...writeFileStatements(env, `${bbs}/tree.log`, buildTree(tree), now));
  await env.DB.batch(stmts);
  // Static pages reference image files, so render after they are stored.
  await env.DB.batch(await rebuildPages(env, bbs, setting, log, tree, now));

  if (ctx.recent) {
    ctx.recent.unshift({ identity, pwdHash: pass, com, time: now, hasImage: !!image });
    ctx.recent.length = Math.min(ctx.recent.length, 20);
  }
  return { bbs, no, resto: resto || null, pwd };
}

// Delete-key removal, as usrdel(). onlyimg keeps the post, drops the image.
export async function opUserDelete(env, args) {
  const { bbs } = args;
  if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
    throw new BoardError('板がありません');
  }
  const setting = await getSetting(env, bbs);
  const targets = new Set((args.numbers || []).map(Number));
  const pass = args.pwd ? await pwdHash(args.pwd) : '';
  let log = await readLog(env, bbs);
  let tree = await readTree(env, bbs);
  const stmts = [];
  let deleted = [];
  const now = Date.now();
  const kept = [];
  for (const p of log) {
    if (targets.has(p.no) && pass && p.pwd === pass) {
      deleted.push(p.no);
      if (p.ext) {
        stmts.push(...deleteFileStatements(env, `${bbs}/src/${p.tim}${p.ext}`));
        stmts.push(...deleteFileStatements(env, `${bbs}/thumb/${p.tim}s.jpg`));
      }
      if (args.onlyimg) {
        kept.push({ ...p, ext: '', w: '', h: '', chk: '' });
      }
    } else {
      kept.push(p);
    }
  }
  if (!deleted.length) {
    throw new BoardError('該当記事が見つからないかパスワードが間違っています');
  }
  log = kept;
  if (!args.onlyimg) {
    const gone = new Set(deleted);
    tree = tree.map((t) => t.filter((n) => !gone.has(n))).filter((t) => t.length);
  }
  stmts.push(...writeFileStatements(env, `${bbs}/img.log`, buildLog(log), now));
  stmts.push(...writeFileStatements(env, `${bbs}/tree.log`, buildTree(tree), now));
  await env.DB.batch(stmts);
  await env.DB.batch(await rebuildPages(env, bbs, setting, log, tree, now));
  return { bbs, deleted };
}

// ---------- read helpers ----------

export function publicPost(p) {
  return {
    no: p.no, now: p.now, name: p.name, email: p.email, sub: p.sub,
    com: p.com, ext: p.ext, w: p.w, h: p.h, tim: p.tim,
    image: p.ext ? `src/${p.tim}${p.ext}` : null,
  };
}

export async function getThreads(env, bbs, page = 0) {
  const setting = await getSetting(env, bbs);
  const log = await readLog(env, bbs);
  const tree = await readTree(env, bbs);
  const posts = new Map(log.map((p) => [p.no, p]));
  const start = page * setting.pageDef;
  return {
    bbs,
    page,
    pages: Math.max(1, Math.ceil(tree.length / setting.pageDef)),
    threads: tree.slice(start, start + setting.pageDef).map((t) => {
      const op = posts.get(t[0]);
      return {
        no: t[0],
        sub: op ? op.sub : '',
        rescount: t.length - 1,
        lastNo: t[t.length - 1],
      };
    }),
  };
}

export async function getThread(env, bbs, no) {
  const log = await readLog(env, bbs);
  const tree = await readTree(env, bbs);
  const treeline = tree.find((t) => t[0] === Number(no));
  if (!treeline) return null;
  const posts = new Map(log.map((p) => [p.no, p]));
  return {
    bbs,
    no: Number(no),
    rescount: treeline.length - 1,
    posts: treeline.map((n) => posts.get(n)).filter(Boolean).map(publicPost),
  };
}

export async function searchPosts(env, bbs, q) {
  const log = await readLog(env, bbs);
  const hits = [];
  for (const p of log) {
    if (p.sub.includes(q) || p.name.includes(q) || p.com.includes(q)) {
      hits.push({ bbs, no: p.no, name: p.name, now: p.now, sub: p.sub, com: p.com });
      if (hits.length >= 100) break;
    }
  }
  return hits;
}

// ---------- write serialization ----------

const WRITE_OPS = { post: opPost, userDelete: opUserDelete };

export class BoardWriter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.recent = [];
  }

  async fetch(request) {
    const { op, args } = await request.json();
    try {
      const result = await this.state.blockConcurrencyWhile(async () => {
        await ensureSchema(this.env);
        // Image bytes travel base64 through the DO boundary.
        if (args.image && args.image.base64) {
          const bin = atob(args.image.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          args.image = { bytes, name: args.image.name || '' };
        }
        if (args.thumb && args.thumb.base64) {
          const bin = atob(args.thumb.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          args.thumb = bytes;
        }
        return WRITE_OPS[op](this.env, args, { recent: this.recent });
      });
      return Response.json({ ok: true, result });
    } catch (e) {
      return Response.json({ ok: false, error: e.message });
    }
  }
}

export async function runWrite(env, bbs, op, args) {
  // Thumbnail generation is a binding call; keep it outside the board
  // Durable Object so it never blocks write serialization.
  if (op === 'post' && args.image && args.image.bytes && env.IMAGES && !args.thumb) {
    const setting = await getSetting(env, bbs);
    args = { ...args, thumb: await makeThumb(env, setting, args.image) };
  }
  if (env.BOARD_WRITER) {
    const stub = env.BOARD_WRITER.get(env.BOARD_WRITER.idFromName(bbs));
    const payload = { ...args };
    if (payload.thumb) {
      let bin = '';
      for (let i = 0; i < payload.thumb.length; i += 32768) {
        bin += String.fromCharCode(...payload.thumb.subarray(i, i + 32768));
      }
      payload.thumb = { base64: btoa(bin) };
    }
    if (payload.image && payload.image.bytes) {
      let bin = '';
      const bytes = payload.image.bytes;
      for (let i = 0; i < bytes.length; i += 32768) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
      }
      payload.image = { base64: btoa(bin), name: payload.image.name || '' };
    }
    const res = await stub.fetch('https://board-writer/op', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, args: payload }),
    });
    const data = await res.json();
    if (!data.ok) throw new BoardError(data.error);
    return data.result;
  }
  await ensureSchema(env);
  return WRITE_OPS[op](env, args, { recent: [] });
}
