// Management operations for kizuna. These run only in the admin Worker
// (cloudflare-simple-admin), never in the public kizuna Worker.
// Canonical copy lives in kizuna-worker; sync with scripts/sync-admin.mjs.

import {
  BoardError,
  DEFAULT_BBS_HTML,
  DEFAULT_SETTING,
  DEFAULT_THREAD_HTML,
  boardExists,
  buildSubject,
  concatBytes,
  deleteFileStatements,
  ensureSchema,
  listFiles,
  parseDat,
  parseSubject,
  readFile,
  sjisEncode,
  statFile,
  utf8Encoder,
  validBoard,
  writeFileStatements,
} from './board-core.js';
import { BBS_CSS, THREAD_CSS } from './defaults-css.js';

export async function opCreateBoard(env, { bbs, title }) {
  if (!validBoard(bbs)) throw new BoardError('板名が不正です');
  if (await boardExists(env, bbs)) throw new BoardError('その板は既にあります');
  const now = Date.now();
  const setting = { ...DEFAULT_SETTING, ...(title ? { title } : {}) };
  const files = {
    [`${bbs}/setting.json`]: utf8Encoder.encode(JSON.stringify(setting, null, 2) + '\n'),
    [`${bbs}/subject.txt`]: new Uint8Array(0),
    [`${bbs}/bbs.html`]: utf8Encoder.encode(DEFAULT_BBS_HTML),
    [`${bbs}/thread.html`]: utf8Encoder.encode(DEFAULT_THREAD_HTML),
    [`${bbs}/bbs.css`]: utf8Encoder.encode(BBS_CSS),
    [`${bbs}/thread.css`]: utf8Encoder.encode(THREAD_CSS),
  };
  const stmts = [];
  for (const [path, bytes] of Object.entries(files)) {
    stmts.push(...writeFileStatements(env, path, bytes, now));
  }
  await env.DB.batch(stmts);
  return { bbs, title: setting.title };
}

export function aboneLine(originalBytes) {
  const line = sjisEncode('あぼーん<>あぼーん<>あぼーん<> あぼーん <>\n');
  if (line.length >= originalBytes.length) return line;
  const padded = new Uint8Array(originalBytes.length).fill(0x20);
  padded.set(line.slice(0, -1), 0);
  padded[padded.length - 1] = 0x0a;
  return padded;
}

export async function opDeletePosts(env, { bbs, key, numbers }) {
  const datFile = await readFile(env, `${bbs}/dat/${key}.dat`);
  if (!datFile) throw new BoardError('スレッドがありません');
  const rawLines = [];
  let start = 0;
  for (let i = 0; i < datFile.bytes.length; i++) {
    if (datFile.bytes[i] === 0x0a) {
      rawLines.push(datFile.bytes.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < datFile.bytes.length) rawLines.push(datFile.bytes.slice(start));
  const targets = new Set(numbers.filter((n) => n > 1 && n <= rawLines.length));
  const out = rawLines.map((line, i) =>
    targets.has(i + 1) ? aboneLine(line) : line,
  );
  await env.DB.batch(
    writeFileStatements(env, `${bbs}/dat/${key}.dat`, concatBytes(out), Date.now()),
  );
  return { bbs, key, deleted: [...targets].sort((a, b) => a - b) };
}

export async function removeSubjectEntry(env, bbs, key, extraStatements) {
  const subjectFile = await readFile(env, `${bbs}/subject.txt`);
  const entries = parseSubject(subjectFile ? subjectFile.bytes : null).filter(
    (e) => e.key !== key,
  );
  await env.DB.batch([
    ...extraStatements,
    ...writeFileStatements(
      env,
      `${bbs}/subject.txt`,
      buildSubject(entries),
      Date.now(),
    ),
  ]);
}

export async function opDeleteThread(env, { bbs, key }) {
  if (!(await statFile(env, `${bbs}/dat/${key}.dat`))) {
    throw new BoardError('スレッドがありません');
  }
  await removeSubjectEntry(env, bbs, key, deleteFileStatements(env, `${bbs}/dat/${key}.dat`));
  return { bbs, key, deleted: true };
}

export async function opArchiveThread(env, { bbs, key }) {
  const datFile = await readFile(env, `${bbs}/dat/${key}.dat`);
  if (!datFile) throw new BoardError('スレッドがありません');
  const kakoPath = `${bbs}/kako/${key.slice(0, 4)}/${key.slice(0, 5)}/${key}.dat`;
  await removeSubjectEntry(env, bbs, key, [
    ...writeFileStatements(env, kakoPath, datFile.bytes, Date.now()),
    ...deleteFileStatements(env, `${bbs}/dat/${key}.dat`),
  ]);
  return { bbs, key, archived: kakoPath };
}

export async function opRestoreSubject(env, { bbs }) {
  const dats = (await listFiles(env, `${bbs}/dat/`)).filter((f) =>
    /\/dat\/\d+\.dat$/.test(f.path),
  );
  const entries = [];
  for (const f of dats) {
    const file = await readFile(env, f.path);
    const posts = parseDat(file.bytes);
    entries.push({
      key: f.path.match(/(\d+)\.dat$/)[1],
      subject: posts[0] ? posts[0].subject : '',
      rescount: posts.length,
      updated: f.updated_at,
    });
  }
  entries.sort((a, b) => b.updated - a.updated);
  await env.DB.batch(
    writeFileStatements(env, `${bbs}/subject.txt`, buildSubject(entries), Date.now()),
  );
  return { bbs, threads: entries.length };
}

export async function opImportThread(env, { bbs, url, firstOnly }) {
  const m = String(url).match(/^(?:https?:\/\/)?([^/]+)\/([^/]+)\/dat\/(\d+)\.dat/);
  const m2 = String(url).match(/read\.cgi\/([^/]+)\/(\d+)/);
  let host, srcBbs, key;
  if (m) [, host, srcBbs, key] = m;
  else if (m2) {
    host = new URL(url).host;
    [, srcBbs, key] = m2;
  } else throw new BoardError('取り込み元のURLが読めません');
  const res = await fetch(`https://${host}/${srcBbs}/dat/${key}.dat`, {
    headers: { 'User-Agent': 'kizuna-worker' },
  });
  if (!res.ok) throw new BoardError(`取り込み元が ${res.status} を返しました`);
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (firstOnly) {
    const nl = bytes.indexOf(0x0a);
    if (nl >= 0) bytes = bytes.slice(0, nl + 1);
  }
  const posts = parseDat(bytes);
  const subjectFile = await readFile(env, `${bbs}/subject.txt`);
  const entries = parseSubject(subjectFile ? subjectFile.bytes : null).filter(
    (e) => e.key !== key,
  );
  entries.unshift({
    key,
    subject: posts[0] ? posts[0].subject : '',
    rescount: posts.length,
  });
  await env.DB.batch([
    ...writeFileStatements(env, `${bbs}/dat/${key}.dat`, bytes, Date.now()),
    ...writeFileStatements(env, `${bbs}/subject.txt`, buildSubject(entries), Date.now()),
  ]);
  return { bbs, key, rescount: posts.length };
}

export async function opPutFile(env, { path, base64 }) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  await env.DB.batch(writeFileStatements(env, path, bytes, Date.now()));
  return { path, size: bytes.length };
}

export async function opDeleteFile(env, { path }) {
  await env.DB.batch(deleteFileStatements(env, path));
  return { path, deleted: true };
}


export const ADMIN_OPS = {
  createBoard: opCreateBoard,
  deletePosts: opDeletePosts,
  deleteThread: opDeleteThread,
  archiveThread: opArchiveThread,
  restoreSubject: opRestoreSubject,
  importThread: opImportThread,
  putFile: opPutFile,
  deleteFile: opDeleteFile,
};

// Direct D1 access, like the rest of simple-admin. Writes are not
// serialized against public posts; run management while the board is quiet.
export async function runAdminOp(env, op, args) {
  await ensureSchema(env);
  return ADMIN_OPS[op](env, args);
}
