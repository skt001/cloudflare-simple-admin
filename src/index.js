// admin: cloudflare-simple-uploader と cloudflare-simple-2ch と kizuna と futaba の管理用 Worker。
//
// 認証は HTTP Basic 認証。ID はメールアドレスっぽい文字列なら何でもよく
// (形の判定は cloudflare-simple-ai と同じく、HTML 仕様(WHATWG)の
// 「valid email address」の正規表現で見る)、実質はパスワードのみで
// 認証する。パスワードは ADMIN_PASSWORD シークレットと照合し、未設定なら全て
// 拒否する。ログイン試行は simple_admin_db の access_log に残す(README 参照)。
// 管理操作は各プロジェクトの ADMIN.md の手順(SQL)を、そのまま GUI から実行する:
// - uploader のファイル削除は files の行削除のみ(残りは ON DELETE CASCADE が消す)
// - 2ch のあぼーんは posts の書き換えのみ(dat キャッシュには触れない)
// - 2ch の物理削除は末尾のレスのみ(posts と dat_lines の両方から消す)。
//   途中を消すと dat の行位置とレス番号がずれるため、対象を末尾に限る
// 左右は独立に扱う。片方の database_id が間違っている(プレースホルダのまま等)場合、
// その側は 500 にせず「未対応」と表示し、もう片方は使える状態に保つ。


// kizuna の板論理は本体リポジトリの board-core.js のコピー(src/kizuna/)。
// 管理操作だけは admin-ops.js としてこちらに置く。
import {
  BoardError as KizunaError,
  ensureSchema as kizunaEnsureSchema,
  getThreads as kizunaGetThreads,
  listBoards as kizunaListBoards,
} from "./kizuna/board-core.js";
import { runAdminOp as kizunaRunAdminOp } from "./kizuna/admin-ops.js";
import {
  BoardError as FutabaError,
  ensureSchema as futabaEnsureSchema,
  listBoards as futabaListBoards,
  readLog as futabaReadLog,
} from "./futaba/board-core.js";
import { runAdminOp as futabaRunAdminOp } from "./futaba/admin-ops.js";

const HTML_TYPE = "text/html; charset=UTF-8";
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const LIST_LIMIT = 100;
const UPLOAD_CHUNK_BYTES = 64 * 1024;
const DOWNLOAD_CHUNKS_PER_QUERY = 64;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// 2ch 本体の保存形式(ADMIN.md 参照): タイトル・名前・本文は & < > を
// エスケープした値で DB に書く。表示側はその前提で組み立てるため、
// 生のまま書くと二重にほどけたり、板の HTML に生タグが混ざったりする。
function escapeStored(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatJst(ms) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms + JST_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

// 2ch 本体の formatJst と同じ表示形式(YYYY/MM/DD(曜) HH:MM:SS、JST)。
function formatDateText(ms) {
  const d = new Date(ms + JST_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${String(d.getUTCFullYear()).padStart(4, "0")}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}(${WEEKDAYS[d.getUTCDay()]}) ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function page(title, body, status = 200) {
  return new Response(
    `<!doctype html>\n<html lang="ja">\n<head>\n<meta charset="UTF-8">\n<title>${escapeHtml(title)}</title>\n` +
    `<style>body{font-family:sans-serif;margin:2em;max-width:1100px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left;vertical-align:top}td.msg{white-space:pre-wrap;word-break:break-all}.flash{background:#eef7ee;border:1px solid #9c9;padding:8px 12px}form{display:inline}</style>\n` +
    `</head>\n<body>\n${body}\n</body>\n</html>\n`,
    { status, headers: { "Content-Type": HTML_TYPE, "Cache-Control": "no-store" } },
  );
}

function notFound() {
  return new Response("Not Found\n", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
  });
}

// database_id の間違い(プレースホルダのまま・取り違え等)で、対象のデータベースに
// 繋がっていない状態かどうか。対象外の DB ではテーブル自体が存在しない。
function isDbUnavailable(error) {
  const message = String(error?.message ?? error);
  return /no such table|no such column|D1_ERROR|Couldn't find DB|no such database/i.test(message);
}

function unavailablePage(name) {
  return page("未対応", `
<h1>未対応</h1>
<p>${escapeHtml(name)} のデータベースに接続できませんでした。wrangler.jsonc の database_id が対象のデータベースを指していない可能性があります。</p>
<p><a href="/">ダッシュボードへ戻る</a></p>
`, 503);
}

// ---------- 認証 ----------

// メールアドレスっぽさの判定は、cloudflare-simple-ai と同じ WHATWG の
// 「valid email address」の正規表現。RFC 5322 の簡略版で、ドメインに
// ドットは不要だが、ラベルのハイフンの位置などの不正な形は弾く。
// 許可リストはなく、ID はログに残すための名乗りとして扱う。実質の認証はパスワードのみ。
const EMAIL_LIKE = /^[a-zA-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function parseBasicAuth(request) {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) return null;
  let decoded;
  try {
    const binary = atob(match[1]);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) return null;
  return { id: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function passwordMatches(input, expected) {
  const [a, b] = await Promise.all([sha256Hex(input), sha256Hex(expected)]);
  return a === b;
}

async function logAccess(db, request, url, loginId, ok) {
  if (!db) return;
  try {
    await db.prepare("INSERT INTO access_log (at, login_id, ok, ip, path, user_agent) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(
        Date.now(), loginId, ok ? 1 : 0,
        request.headers.get("CF-Connecting-IP") ?? "",
        url.pathname,
        request.headers.get("User-Agent") ?? "",
      )
      .run();
  } catch {
    // ログの失敗で認証や操作自体は止めない。
  }
}

function redirectWithMessage(message) {
  return new Response(null, {
    status: 303,
    headers: { Location: `/?msg=${encodeURIComponent(message)}`, "Cache-Control": "no-store" },
  });
}

// 初期化系(影響範囲が全体)のための確認画面。対象の説明と実行ボタンのみを出す。
function confirmPage(heading, description, action) {
  return page(heading, `
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(description)}</p>
<p>この操作は取り消せません。</p>
<form method="post" action="${action}"><button type="submit">実行する</button></form>
<p><a href="/">キャンセルして戻る</a></p>
`);
}

// ---------- uploader ----------

async function listFiles(db) {
  const { results } = await db.prepare(
    `SELECT id, file_no, name, size, comment, created_at, download_count, status,
       download_password_hash IS NOT NULL AS has_password,
       delete_key_hash IS NOT NULL AS has_delete_key
     FROM files ORDER BY file_no DESC LIMIT ?`,
  ).bind(LIST_LIMIT).all();
  return results;
}

async function uploaderSummary(db) {
  const row = await db.prepare(
    `SELECT COUNT(*) AS total,
       COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0) AS ready,
       COALESCE(SUM(CASE WHEN status = 'uploading' THEN 1 ELSE 0 END), 0) AS uploading,
       COALESCE(SUM(size), 0) AS bytes
     FROM files`,
  ).first();
  return row;
}

async function forceDownload(db, id) {
  const file = await db.prepare("SELECT * FROM files WHERE id = ?").bind(id).first();
  if (!file || file.status !== "ready") return notFound();
  const chunkCount = Math.ceil(file.size / UPLOAD_CHUNK_BYTES);
  const summary = await db.prepare(
    `SELECT COUNT(*) AS chunk_count, COALESCE(SUM(length(data)), 0) AS total_bytes,
       COALESCE(SUM(CASE WHEN chunk_index < 0 OR chunk_index >= ?
         OR length(data) != MIN(?, ? - chunk_index * ?) THEN 1 ELSE 0 END), 0) AS invalid_chunks
     FROM file_chunks WHERE file_id = ?`,
  ).bind(chunkCount, UPLOAD_CHUNK_BYTES, file.size, UPLOAD_CHUNK_BYTES, id).first();
  if (summary.chunk_count !== chunkCount || summary.total_bytes !== file.size || summary.invalid_chunks !== 0) {
    console.error("Stored file chunks are incomplete:", id);
    return new Response("保存データが不完全なため、ダウンロードできません。\n", {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
    });
  }
  let nextIndex = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { results } = await db.prepare(
          `SELECT chunk_index, data FROM file_chunks
           WHERE file_id = ? AND chunk_index >= ? ORDER BY chunk_index LIMIT ?`,
        ).bind(id, nextIndex, DOWNLOAD_CHUNKS_PER_QUERY).all();
        const expected = Math.min(DOWNLOAD_CHUNKS_PER_QUERY, chunkCount - nextIndex);
        if (results.length !== expected) throw new Error("Stored file chunks are incomplete");
        for (const row of results) {
          const bytes = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
          const expectedBytes = Math.min(UPLOAD_CHUNK_BYTES, file.size - nextIndex * UPLOAD_CHUNK_BYTES);
          if (row.chunk_index !== nextIndex || bytes.byteLength !== expectedBytes) {
            throw new Error("Stored file chunks are incomplete");
          }
          controller.enqueue(bytes);
          nextIndex++;
        }
        if (nextIndex === chunkCount) controller.close();
      } catch (error) {
        console.error("Forced download failed:", id, error);
        controller.error(error);
      }
    },
  });
  const fallback = file.name.replace(/[^\x20-\x7e]/g, "_").replaceAll('"', "_");
  // filename* の追加エンコードは uploader 本体の contentDisposition に合わせる
  // (encodeURIComponent が素通しする ' ( ) * も %xx にする)。
  const encoded = encodeURIComponent(file.name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(file.size),
      "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
      "Cache-Control": "no-store",
    },
  });
}

async function forceDeleteFile(db, id) {
  const file = await db.prepare("SELECT id FROM files WHERE id = ?").bind(id).first();
  if (!file) return notFound();
  // ADMIN.md の手順どおり files の行だけを消す。file_chunks / file_download_tokens /
  // file_auth_attempts は ON DELETE CASCADE で一緒に消える。
  await db.prepare("DELETE FROM files WHERE id = ?").bind(id).run();
  return redirectWithMessage(`ファイル ${id} を削除しました`);
}

async function resetUploaderConfirm(db) {
  const summary = await uploaderSummary(db);
  return confirmPage(
    "uploader 初期化",
    `全 ${summary.total} 件のファイル(合計 ${summary.bytes} バイト)を削除し、空の状態に戻します。アップロード中の予約も消えます。`,
    "/uploader/reset",
  );
}

async function resetUploader(db) {
  await db.prepare("DELETE FROM files").run();
  return redirectWithMessage("uploader を初期化しました");
}

// ---------- 2ch ----------

async function getThreadInfo(db) {
  const thread = await db.prepare("SELECT id, title, created_at, modified_at FROM thread LIMIT 1").first();
  if (!thread) return null;
  const stats = await db.prepare("SELECT COUNT(*) AS count, COALESCE(MAX(no), 0) AS last_no FROM posts").first();
  return { ...thread, count: stats.count, lastNo: stats.last_no };
}

async function listPosts(db) {
  const { results } = await db.prepare(
    "SELECT no, name, mail, date_text, poster_id, message FROM posts ORDER BY no DESC LIMIT ?",
  ).bind(LIST_LIMIT).all();
  return results;
}

async function abonPost(db, no) {
  // ADMIN.md の [template:abon] と同じ書き換え。1 番は対象外(no >= 2 の条件込み)。
  const result = await db.prepare(
    "UPDATE posts SET name = 'あぼーん', mail = '', date_text = 'あぼーん', poster_id = '', message = 'あぼーん' WHERE no >= 2 AND (no = ?)",
  ).bind(no).run();
  if (result.meta.changes === 0) {
    return redirectWithMessage(`${no} 番はあぼーんの対象外か、存在しません`);
  }
  return redirectWithMessage(`${no} 番をあぼーんしました`);
}

async function deletePost(db, no) {
  const post = await db.prepare("SELECT no FROM posts WHERE no = ?").bind(no).first();
  if (!post) return notFound();
  // 物理削除は末尾のみ。途中を消すと欠番になり、番号を持たない dat の行位置と
  // レス番号がずれるため、最大番号でない指定は拒否する(あぼーんの no >= 2 と同じ考え方)。
  // 1 番も対象外(あぼーんと同じ)。1 番ごと消す場合は「1含めて初期化」を使う。
  if (no === 1) {
    return redirectWithMessage("1 番は物理削除できません(消す場合は「1含めて初期化」を使ってください)");
  }
  const [deleted] = await db.batch([
    db.prepare("DELETE FROM posts WHERE no = ? AND no = (SELECT MAX(no) FROM posts)").bind(no),
    db.prepare("DELETE FROM dat_lines WHERE no = ? AND NOT EXISTS (SELECT 1 FROM posts WHERE no = ?)").bind(no, no),
  ]);
  if (deleted.meta.changes === 0) {
    return redirectWithMessage(`${no} 番は末尾ではないか、存在しないため物理削除できません`);
  }
  return redirectWithMessage(`${no} 番を物理削除しました`);
}

async function resetExceptFirstConfirm(db) {
  const row = await db.prepare("SELECT COUNT(*) AS c FROM posts WHERE no >= 2").first();
  return confirmPage(
    "2ch 1以外初期化",
    `2 番以降の ${row.c} 件のレスを削除し、スレッドタイトルと 1 番だけを残します。`,
    "/2ch/reset/except-first",
  );
}

async function resetExceptFirst(db) {
  await db.batch([
    db.prepare("DELETE FROM posts WHERE no >= 2"),
    db.prepare("DELETE FROM dat_lines WHERE no >= 2"),
  ]);
  return redirectWithMessage("2 番以降を削除しました");
}

async function resetAllConfirm(db) {
  const row = await db.prepare("SELECT COUNT(*) AS c FROM posts").first();
  return confirmPage(
    "2ch 1含めて初期化",
    `全 ${row.c} 件のレスとスレッドを削除し、初期化前の状態に戻します。`,
    "/2ch/reset/all",
  );
}

async function resetAll(db) {
  await db.batch([
    db.prepare("DELETE FROM posts"),
    db.prepare("DELETE FROM dat_lines"),
    db.prepare("DELETE FROM thread"),
  ]);
  return redirectWithMessage("スレッドを初期化しました");
}

// スレッドがないときだけ、init.sql と同じ内容で thread と 1 番を作る。
async function createFirstPost(db, request) {
  const form = await request.formData();
  const title = String(form.get("title") ?? "").trim();
  const message = String(form.get("message") ?? "").trim();
  if (title === "" || message === "") {
    return redirectWithMessage("タイトルと本文を入力してください");
  }
  if (message.length > 4096) {
    return redirectWithMessage("本文が長すぎます(4096 文字まで)");
  }
  const count = await db.prepare("SELECT COUNT(*) AS c FROM posts").first();
  if (count.c > 0) {
    return redirectWithMessage("既にスレッドがあるため、1 番は作れません");
  }
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM thread"),
    db.prepare("INSERT INTO thread (id, title, created_at, modified_at) VALUES (1, ?, ?, ?)").bind(escapeStored(title), now, now),
    db.prepare(
      "INSERT INTO posts (no, name, mail, date_text, poster_id, message, posted_at, source) VALUES (1, '名無しさん', '', ?, 'Admin001', ?, ?, 'web')",
    ).bind(formatDateText(now), escapeStored(message), now),
  ]);
  return redirectWithMessage("スレッドを作成しました");
}

// ---------- 画面 ----------

async function dashboard(env, url) {
  const msg = url.searchParams.get("msg");
  const up = await uploaderSection(env.simple_uploader_db);
  const bbs = await chSection(env.simple_2ch_db);
  const kizuna = await kizunaSection(env.kizuna_db);
  const futaba = await futabaSection(env.futaba_db);
  const log = await accessLogSection(env.simple_admin_db);
  return page("admin", `
<h1>admin</h1>
${msg ? `<p class="flash">${escapeHtml(msg)}</p>` : ""}
${up}
${bbs}
${kizuna}
${futaba}
${log}
`);
}

async function accessLogSection(db) {
  if (!db) return `<h2>アクセスログ</h2>\n<p>未対応です(バインディング simple_admin_db がありません)。</p>`;
  let rows;
  try {
    ({ results: rows } = await db.prepare(
      "SELECT at, login_id, ok, ip, path, user_agent FROM access_log ORDER BY id DESC LIMIT ?",
    ).bind(LIST_LIMIT).all());
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>アクセスログ</h2>\n<p>未対応です(データベースに接続できませんでした。database_id が simple-admin-db を指しているか確認してください)。</p>`;
  }
  const trs = rows.map((r) => `<tr>
    <td>${formatJst(r.at)}</td><td>${escapeHtml(r.login_id)}</td><td>${r.ok ? "成功" : "失敗"}</td>
    <td>${escapeHtml(r.ip)}</td><td>${escapeHtml(r.path)}</td><td>${escapeHtml(r.user_agent)}</td>
  </tr>`).join("\n");
  return `<h2>アクセスログ</h2>
<p>ログイン試行の記録です。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>日時(JST)</th><th>ID</th><th>結果</th><th>IP</th><th>パス</th><th>User-Agent</th></tr>
${trs}
</table>`;
}

async function uploaderSection(db) {
  if (!db) return `<h2>uploader</h2>\n<p>未対応です(バインディング simple_uploader_db がありません)。</p>`;
  let summary, files;
  try {
    [summary, files] = await Promise.all([uploaderSummary(db), listFiles(db)]);
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>uploader</h2>\n<p>未対応です(データベースに接続できませんでした。database_id が simple-uploader-db を指しているか確認してください)。</p>`;
  }
  const fileRows = files.map((f) => `<tr>
    <td>${f.file_no}</td><td>${escapeHtml(f.name)}</td><td>${f.size}</td>
    <td>${escapeHtml(f.comment)}</td><td>${formatJst(f.created_at)}</td>
    <td>${f.download_count}</td><td>${f.status}</td>
    <td>${f.has_password ? "あり" : "なし"}</td><td>${f.has_delete_key ? "あり" : "なし"}</td>
    <td>${f.status === "ready" ? `<a href="/uploader/files/${encodeURIComponent(f.id)}/download">強制ダウンロード</a> ` : ""}<form method="post" action="/uploader/files/${encodeURIComponent(f.id)}/delete" onsubmit="return confirm('このファイルを削除しますか？')"><button type="submit">強制削除</button></form></td>
  </tr>`).join("\n");
  return `<h2>uploader</h2>
<p>ファイル ${summary.total} 件(公開 ${summary.ready} / アップロード中 ${summary.uploading})、合計 ${summary.bytes} バイト。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>No.</th><th>名前</th><th>サイズ</th><th>コメント</th><th>日時(JST)</th><th>DL</th><th>状態</th><th>PW</th><th>削除キー</th><th>操作</th></tr>
${fileRows}
</table>
<p><form method="get" action="/uploader/reset"><button type="submit">uploader を初期化</button></form></p>`;
}

async function chSection(db) {
  if (!db) return `<h2>2ch</h2>\n<p>未対応です(バインディング simple_2ch_db がありません)。</p>`;
  let thread, posts;
  try {
    [thread, posts] = await Promise.all([getThreadInfo(db), listPosts(db)]);
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>2ch</h2>\n<p>未対応です(データベースに接続できませんでした。database_id が simple-2ch-db を指しているか確認してください)。</p>`;
  }
  const postRows = posts.map((p) => `<tr>
    <td>${p.no}</td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.mail)}</td>
    <td>${escapeHtml(p.date_text)}</td><td>${escapeHtml(p.poster_id)}</td>
    <td class="msg">${escapeHtml(p.message)}</td>
    <td>${p.no >= 2 ? `<form method="post" action="/2ch/posts/${p.no}/abon" onsubmit="return confirm('${p.no} 番をあぼーんしますか？')"><button type="submit">あぼーん</button></form> ` : ""}${thread && p.no >= 2 && p.no === thread.lastNo ? `<form method="post" action="/2ch/posts/${p.no}/delete" onsubmit="return confirm('${p.no} 番(末尾)を物理削除しますか？')"><button type="submit">物理削除</button></form>` : ""}</td>
  </tr>`).join("\n");
  if (!thread || thread.count === 0) {
    return `<h2>2ch</h2>
<p>スレッドがありません。最初のレスを作成します。</p>
<form method="post" action="/2ch/first-post">
<p>タイトル <input type="text" name="title" size="60"></p>
<p>本文<br><textarea name="message" rows="4" cols="60"></textarea></p>
<p><button type="submit">1 番を作成</button></p>
</form>`;
  }
  return `<h2>2ch</h2>
<p>スレッド「${escapeHtml(thread.title)}」 レス ${thread.count} 件(最大番号 ${thread.lastNo})。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>No.</th><th>名前</th><th>メール</th><th>日付</th><th>ID</th><th>本文</th><th>操作</th></tr>
${postRows}
</table>
<p><form method="get" action="/2ch/reset/except-first"><button type="submit">1以外初期化</button></form>
<form method="get" action="/2ch/reset/all"><button type="submit">1含めて初期化</button></form></p>`;
}


// ---------- kizuna ----------

async function kizunaSection(db) {
  if (!db) return `<h2>kizuna</h2>\n<p>未対応です(バインディング kizuna_db がありません)。</p>`;
  let boards;
  try {
    boards = await kizunaListBoards({ DB: db });
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>kizuna</h2>
<p>files / chunks 表がありません。database_id が kizuna のデータベースを指していることを確認してから初期化してください。</p>
<form method="post" action="/kizuna/init"><button type="submit">kizuna の表を作成</button></form>`;
  }
  const sections = [];
  for (const board of boards) {
    const threads = await kizunaGetThreads({ DB: db }, board.bbs);
    const rows = threads.map((t) => `<tr>
      <td>${escapeHtml(t.key)}</td><td>${escapeHtml(t.subject)}</td><td>${t.rescount}</td>
      <td><form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/archive/${encodeURIComponent(t.key)}" onsubmit="return confirm('このスレッドを倉庫へ移しますか？')"><button type="submit">倉庫</button></form>
      <form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/delete-thread/${encodeURIComponent(t.key)}" onsubmit="return confirm('このスレッドを削除しますか？')"><button type="submit">削除</button></form></td>
    </tr>`).join("\n");
    sections.push(`<h3>${escapeHtml(board.title)} (${escapeHtml(board.bbs)})</h3>
<table>
<tr><th>key</th><th>タイトル</th><th>レス</th><th>操作</th></tr>
${rows}
</table>
<form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/delete-posts">
スレッドkey <input type="text" name="key" size="14">
レス番号 <input type="text" name="numbers" size="14" placeholder="5,10-12">
<button type="submit">レス削除</button>
</form>
<form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/restore" onsubmit="return confirm('subject.txt を dat 一覧から作り直しますか？')"><button type="submit">subject.txt 復帰</button></form>
<form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/import">
dat URL <input type="text" name="url" size="50">
<label><input type="checkbox" name="firstOnly" value="1"> 1番のみ</label>
<button type="submit">取り込み</button>
</form>`);
  }
  return `<h2>kizuna</h2>
${sections.join("\n")}
<h3>板を作成</h3>
<form method="post" action="/kizuna/boards">
板名 <input type="text" name="bbs" size="16">
タイトル <input type="text" name="title" size="30">
<button type="submit">作成</button>
</form>`;
}

function parseNumbers(text) {
  const numbers = [];
  for (const part of String(text ?? "").split(",")) {
    const m = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(part);
    if (!m) continue;
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    for (let n = from; n <= to; n++) numbers.push(n);
  }
  return numbers;
}

async function routeKizuna(db, request, path, method) {
  const env = { DB: db };
  try {
    if (method === "POST" && path === "/kizuna/init") {
      await kizunaEnsureSchema(env);
      return redirectWithMessage("kizuna の表を作成しました");
    }
    if (method === "POST" && path === "/kizuna/boards") {
      const form = await request.formData();
      const r = await kizunaRunAdminOp(env, "createBoard", {
        bbs: String(form.get("bbs") ?? ""),
        title: String(form.get("title") ?? ""),
      });
      return redirectWithMessage(`板 ${r.bbs} を作成しました`);
    }
    const m = /^\/kizuna\/([^/]+)\/(archive|delete-thread)\/(\d+)$/.exec(path);
    if (method === "POST" && m) {
      const [, bbs, action, key] = m;
      await kizunaRunAdminOp(env, action === "archive" ? "archiveThread" : "deleteThread",
        { bbs: decodeURIComponent(bbs), key });
      return redirectWithMessage(action === "archive" ? "倉庫へ移しました" : "スレッドを削除しました");
    }
    const m2 = /^\/kizuna\/([^/]+)\/(delete-posts|restore|import)$/.exec(path);
    if (method === "POST" && m2) {
      const bbs = decodeURIComponent(m2[1]);
      if (m2[2] === "delete-posts") {
        const form = await request.formData();
        const r = await kizunaRunAdminOp(env, "deletePosts", {
          bbs,
          key: String(form.get("key") ?? ""),
          numbers: parseNumbers(form.get("numbers")),
        });
        return redirectWithMessage(`レスを削除しました(${r.deleted.join(",")})`);
      }
      if (m2[2] === "restore") {
        const r = await kizunaRunAdminOp(env, "restoreSubject", { bbs });
        return redirectWithMessage(`subject.txt を復帰しました(${r.threads}スレッド)`);
      }
      const form = await request.formData();
      const r = await kizunaRunAdminOp(env, "importThread", {
        bbs,
        url: String(form.get("url") ?? ""),
        firstOnly: form.get("firstOnly") === "1",
      });
      return redirectWithMessage(`取り込みました(${r.key}、${r.rescount}レス)`);
    }
  } catch (error) {
    if (error instanceof KizunaError) return redirectWithMessage(error.message);
    throw error;
  }
  return notFound();
}

// ---------- POST の自オリジンチェック ----------

// Basic 認証はブラウザがオリジン単位で自動送信するため、ログイン中に
// 悪意あるサイトのフォームから POST される余地がある。POST のときは
// Origin(なければ Referer)が自オリジンかどうかを確認する。どちらも
// ない場合はブラウザ以外のクライアントとして通す。
function isSameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");
  const source = origin ?? referer;
  if (!source) return true;
  try {
    return new URL(source).host === url.host;
  } catch {
    return false;
  }
}

function forbidden() {
  return new Response("Forbidden\n", {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
  });
}

// ---------- futaba ----------

async function futabaSection(db) {
  if (!db) return `<h2>futaba</h2>\n<p>未対応です(バインディング futaba_db がありません)。</p>`;
  let boards;
  try {
    boards = await futabaListBoards({ DB: db });
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>futaba</h2>
<p>files / chunks 表がありません。database_id が futaba のデータベースを指していることを確認してから初期化してください。</p>
<form method="post" action="/futaba/init"><button type="submit">futaba の表を作成</button></form>`;
  }
  const sections = [];
  for (const board of boards) {
    const log = await futabaReadLog({ DB: db }, board.bbs);
    const rows = log.slice(0, LIST_LIMIT).map((p) => `<tr>
      <td>${p.no}</td><td>${escapeHtml(p.now)}</td><td>${escapeHtml(p.sub)}</td>
      <td>${escapeHtml(p.name)}</td><td class="msg">${escapeHtml(p.com)}</td>
      <td>${p.ext ? escapeHtml(p.tim + p.ext) : ""}</td>
      <td><form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/delete-posts" onsubmit="return confirm('${p.no} 番を削除しますか？')"><input type="hidden" name="numbers" value="${p.no}"><button type="submit">削除</button></form>
      ${p.ext ? `<form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/delete-posts" onsubmit="return confirm('${p.no} 番の画像だけ消しますか？')"><input type="hidden" name="numbers" value="${p.no}"><input type="hidden" name="onlyimg" value="on"><button type="submit">画像だけ</button></form>` : ""}</td>
    </tr>`).join("\n");
    sections.push(`<h3>${escapeHtml(board.title)} (${escapeHtml(board.bbs)})</h3>
<p>記事 ${log.length} 件。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>No.</th><th>投稿日</th><th>題名</th><th>投稿者</th><th>コメント</th><th>添付</th><th>操作</th></tr>
${rows}
</table>
<form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/rebuild"><button type="submit">静的HTMLを再生成</button></form>
<h4>管理人投稿</h4>
<form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/admin-post">
おなまえ <input type="text" name="name" size="20">
題名 <input type="text" name="sub" size="30">
レス先No. <input type="text" name="resto" size="8"><br>
<textarea name="com" cols="60" rows="4"></textarea><br>
<button type="submit">投稿</button>
</form>`);
  }
  return `<h2>futaba</h2>
${sections.join("\n")}
<h3>板を作成</h3>
<form method="post" action="/futaba/boards">
板名 <input type="text" name="bbs" size="16">
タイトル <input type="text" name="title" size="30">
<button type="submit">作成</button>
</form>`;
}

async function routeFutaba(db, request, path, method) {
  const env = { DB: db };
  try {
    if (method === "POST" && path === "/futaba/init") {
      await futabaEnsureSchema(env);
      return redirectWithMessage("futaba の表を作成しました");
    }
    if (method === "POST" && path === "/futaba/boards") {
      const form = await request.formData();
      const r = await futabaRunAdminOp(env, "createBoard", {
        bbs: String(form.get("bbs") ?? ""),
        title: String(form.get("title") ?? ""),
      });
      return redirectWithMessage(`板 ${r.bbs} を作成しました`);
    }
    const m = /^\/futaba\/([^/]+)\/(delete-posts|rebuild|admin-post)$/.exec(path);
    if (method === "POST" && m) {
      const bbs = decodeURIComponent(m[1]);
      if (m[2] === "rebuild") {
        const r = await futabaRunAdminOp(env, "rebuild", { bbs });
        return redirectWithMessage(`静的HTMLを再生成しました(${r.threads}スレッド)`);
      }
      const form = await request.formData();
      if (m[2] === "delete-posts") {
        const r = await futabaRunAdminOp(env, "deletePosts", {
          bbs,
          numbers: parseNumbers(form.get("numbers")),
          onlyimg: form.get("onlyimg") === "on",
        });
        return redirectWithMessage(`削除しました(${r.deleted.join(",")})`);
      }
      const r = await futabaRunAdminOp(env, "adminPost", {
        bbs,
        resto: String(form.get("resto") ?? ""),
        name: String(form.get("name") ?? ""),
        sub: String(form.get("sub") ?? ""),
        com: String(form.get("com") ?? ""),
        email: "",
        pwd: "",
        textonly: true,
        image: null,
        ip: "",
      });
      return redirectWithMessage(`管理人投稿しました(No.${r.no})`);
    }
  } catch (error) {
    if (error instanceof FutabaError) return redirectWithMessage(error.message);
    throw error;
  }
  return notFound();
}

// ---------- ルーター ----------

function routeUploader(db, path, method) {
  const download = /^\/uploader\/files\/([^/]+)\/download$/.exec(path);
  if (method === "GET" && download) return forceDownload(db, decodeURIComponent(download[1]));

  const delFile = /^\/uploader\/files\/([^/]+)\/delete$/.exec(path);
  if (method === "POST" && delFile) return forceDeleteFile(db, decodeURIComponent(delFile[1]));

  if (method === "GET" && path === "/uploader/reset") return resetUploaderConfirm(db);
  if (method === "POST" && path === "/uploader/reset") return resetUploader(db);

  return notFound();
}

function route2ch(db, request, path, method) {
  const abon = /^\/2ch\/posts\/(\d+)\/abon$/.exec(path);
  if (method === "POST" && abon) return abonPost(db, Number(abon[1]));

  const delPost = /^\/2ch\/posts\/(\d+)\/delete$/.exec(path);
  if (method === "POST" && delPost) return deletePost(db, Number(delPost[1]));

  if (method === "GET" && path === "/2ch/reset/except-first") return resetExceptFirstConfirm(db);
  if (method === "POST" && path === "/2ch/reset/except-first") return resetExceptFirst(db);
  if (method === "GET" && path === "/2ch/reset/all") return resetAllConfirm(db);
  if (method === "POST" && path === "/2ch/reset/all") return resetAll(db);
  if (method === "POST" && path === "/2ch/first-post") return createFirstPost(db, request);

  return notFound();
}

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (method === "GET" && path === "/") return dashboard(env, url);

  // 左右は独立。片方の DB に繋がらなくても、もう片方と画面自体は落とさない。
  if (path.startsWith("/uploader")) {
    if (!env.simple_uploader_db) return unavailablePage("uploader");
    try {
      return await routeUploader(env.simple_uploader_db, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("uploader");
      throw error;
    }
  }
  if (path.startsWith("/2ch")) {
    if (!env.simple_2ch_db) return unavailablePage("2ch");
    try {
      return await route2ch(env.simple_2ch_db, request, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("2ch");
      throw error;
    }
  }

  if (path.startsWith("/futaba")) {
    if (!env.futaba_db) return unavailablePage("futaba");
    try {
      return await routeFutaba(env.futaba_db, request, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("futaba");
      throw error;
    }
  }

  if (path.startsWith("/kizuna")) {
    if (!env.kizuna_db) return unavailablePage("kizuna");
    try {
      return await routeKizuna(env.kizuna_db, request, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("kizuna");
      throw error;
    }
  }

  return notFound();
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      // パスワードのシークレットが未設定なら、開かずに全て拒否する(フェイルクローズ)。
      if (typeof env.ADMIN_PASSWORD !== "string" || env.ADMIN_PASSWORD === "") {
        return new Response("認証が設定されていません(ADMIN_PASSWORD シークレットが未設定です)。\n", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
        });
      }
      const credentials = parseBasicAuth(request);
      const ok = credentials !== null
        && EMAIL_LIKE.test(credentials.id)
        && (await passwordMatches(credentials.password, env.ADMIN_PASSWORD));
      // 資格情報を持ったリクエスト(=ログイン試行)だけを記録する。
      if (request.headers.get("Authorization")) {
        await logAccess(env.simple_admin_db, request, url, credentials?.id ?? "", ok);
      }
      if (!ok) {
        return new Response("認証が必要です。\n", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Basic realm="admin", charset="UTF-8"',
            "Content-Type": "text/plain; charset=UTF-8",
            "Cache-Control": "no-store",
          },
        });
      }
      if (request.method === "POST" && !isSameOrigin(request, url)) {
        return forbidden();
      }
      return await route(request, env, url);
    } catch (error) {
      console.error(error);
      return new Response("サーバーでエラーが発生しました。\n", {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
      });
    }
  },
};
