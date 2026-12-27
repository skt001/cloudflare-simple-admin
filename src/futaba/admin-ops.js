// Management operations for futaba. These run only in the futaba-admin
// Worker, never in the public futaba Worker.

import {
  BoardError,
  DEFAULT_SETTING,
  boardExists,
  buildLog,
  buildTree,
  deleteFileStatements,
  ensureSchema,
  getSetting,
  opPost,
  readLog,
  readTree,
  rebuildPages,
  utf8Encoder,
  validBoard,
  writeFileStatements,
} from './board-core.js';

export async function opCreateBoard(env, args) {
  const { bbs } = args;
  if (!validBoard(bbs)) throw new BoardError('板名が不正です');
  if (await boardExists(env, bbs)) throw new BoardError('その板は既にあります');
  const setting = { ...DEFAULT_SETTING, title: String(args.title || DEFAULT_SETTING.title) };
  const now = Date.now();
  // Initial dummy post, as init() in the original.
  const log = [{
    no: 1, now: '02/01/01(月)00:00', name: '名無し', email: '', sub: '無題',
    com: '本文なし', url: '', host: '', pwd: '', ext: '', w: '', h: '',
    tim: '', chk: '',
  }];
  const tree = [[1]];
  const stmts = [
    ...writeFileStatements(env, `${bbs}/setting.json`,
      utf8Encoder.encode(JSON.stringify(setting, null, 2)), now),
    ...writeFileStatements(env, `${bbs}/img.log`, buildLog(log), now),
    ...writeFileStatements(env, `${bbs}/tree.log`, buildTree(tree), now),
    ...(await rebuildPages(env, bbs, setting, log, tree, now)),
  ];
  await env.DB.batch(stmts);
  return { bbs, title: setting.title };
}

export async function opDeletePosts(env, args) {
  const { bbs } = args;
  if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
    throw new BoardError('板がありません');
  }
  const setting = await getSetting(env, bbs);
  const targets = new Set((args.numbers || []).map(Number));
  let log = await readLog(env, bbs);
  let tree = await readTree(env, bbs);
  const stmts = [];
  const deleted = [];
  const now = Date.now();
  const kept = [];
  for (const p of log) {
    if (targets.has(p.no)) {
      deleted.push(p.no);
      if (p.ext) {
        stmts.push(...deleteFileStatements(env, `${bbs}/src/${p.tim}${p.ext}`));
        stmts.push(...deleteFileStatements(env, `${bbs}/thumb/${p.tim}s.jpg`));
      }
      if (args.onlyimg) kept.push({ ...p, ext: '', w: '', h: '', chk: '' });
    } else {
      kept.push(p);
    }
  }
  if (!deleted.length) throw new BoardError('該当記事が見つかりません');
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

export async function opRebuild(env, args) {
  const { bbs } = args;
  if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
    throw new BoardError('板がありません');
  }
  const setting = await getSetting(env, bbs);
  const log = await readLog(env, bbs);
  const tree = await readTree(env, bbs);
  await env.DB.batch(await rebuildPages(env, bbs, setting, log, tree, Date.now()));
  return { bbs, threads: tree.length };
}

export async function opAdminPost(env, args) {
  return opPost(env, { ...args, admin: true }, { recent: [] });
}

export async function opPutFile(env, args) {
  const path = String(args.path || '');
  if (!path || path.includes('..')) throw new BoardError('パスが不正です');
  const bytes = typeof args.content === 'string'
    ? utf8Encoder.encode(args.content) : args.content;
  await env.DB.batch(writeFileStatements(env, path, bytes, Date.now()));
  return { path, size: bytes.length };
}

export async function opDeleteFile(env, args) {
  const path = String(args.path || '');
  if (!path || path.includes('..')) throw new BoardError('パスが不正です');
  await env.DB.batch(deleteFileStatements(env, path));
  return { path };
}

export const ADMIN_OPS = {
  createBoard: opCreateBoard,
  deletePosts: opDeletePosts,
  rebuild: opRebuild,
  adminPost: opAdminPost,
  putFile: opPutFile,
  deleteFile: opDeleteFile,
};

// Direct D1 access. Writes are not serialized against public posts;
// run management while the board is quiet.
export async function runAdminOp(env, op, args) {
  await ensureSchema(env);
  return ADMIN_OPS[op](env, args);
}
