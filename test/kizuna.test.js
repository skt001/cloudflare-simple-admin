import assert from "node:assert/strict";
import test from "node:test";
import { call, makeEnv } from "./helpers.js";
import { opPost } from "../src/kizuna/board-core.js";

function form(fields) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

async function seededBoard(env) {
  const created = await call(env, "/kizuna/boards", form({ bbs: "test1", title: "テスト板" }));
  assert.equal(created.status, 303);
  const thread = await opPost(
    { DB: env.kizuna_db },
    { bbs: "test1", key: "", subject: "最初のスレ", from: "", mail: "", message: "本文😀" },
  );
  await opPost(
    { DB: env.kizuna_db },
    { bbs: "test1", key: thread.key, subject: "", from: "", mail: "", message: "消したいレス" },
  );
  return thread.key;
}

test("kizuna: 板を作成してダッシュボードにスレッドが出る", async () => {
  const env = makeEnv();
  await seededBoard(env);
  const response = await call(env, "/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("テスト板 (test1)"));
  assert.ok(html.includes("最初のスレ"));
});

test("kizuna: レス削除で dat があぼーんになる", async () => {
  const env = makeEnv();
  const key = await seededBoard(env);
  const response = await call(env, "/kizuna/test1/delete-posts", form({ key, numbers: "2" }));
  assert.equal(response.status, 303);
  const row = env.kizuna_db.sqlite
    .prepare("SELECT data FROM chunks WHERE path = ? ORDER BY idx")
    .all(`test1/dat/${key}.dat`);
  const dat = new TextDecoder("shift_jis").decode(
    Buffer.concat(row.map((r) => Buffer.from(r.data))),
  );
  assert.ok(dat.split("\n")[1].startsWith("あぼーん<>"), dat);
});

test("kizuna: 倉庫送りと subject.txt 復帰", async () => {
  const env = makeEnv();
  const key = await seededBoard(env);
  let response = await call(env, `/kizuna/test1/archive/${key}`, { method: "POST" });
  assert.equal(response.status, 303);
  const kako = env.kizuna_db.sqlite
    .prepare("SELECT path FROM files WHERE path LIKE 'test1/kako/%'")
    .all();
  assert.equal(kako.length, 1);
  response = await call(env, "/kizuna/test1/restore", { method: "POST" });
  assert.equal(response.status, 303);
  assert.ok(decodeURIComponent(response.headers.get("Location")).includes("0スレッド"));
});

test("kizuna: 認証なしでは触れない", async () => {
  const env = makeEnv();
  const { callRaw } = await import("./helpers.js");
  const response = await callRaw(env, "/kizuna/boards", form({ bbs: "x", title: "y" }));
  assert.equal(response.status, 401);
});
