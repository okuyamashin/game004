/**
 * 全4戦 → エンディングをスタブで通し、絵ON/OFF両方で epilogue に到達することを検証。
 * 「最終の影へ進む」ループ・pending 挨絵ロック・退く誤逃走もカバー。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const llm = await import(pathToFileURL(path.join(root, "js/llm.js")).href);
const image = await import(pathToFileURL(path.join(root, "js/image.js")).href);
const engine = await import(pathToFileURL(path.join(root, "js/engine.js")).href);
const { PACING, nextBattleNumber, SAVE_KEY } = await import(
  pathToFileURL(path.join(root, "js/data.js")).href
);

llm.setStubMode(true);

function pickWinChoice(s) {
  const cs = s.encounter?.choices || [];
  return (
    cs.find((c) => /話|問|譲|差|冠|ガラク/.test(c)) ||
    cs.find((c) => /斬|攻|全力/.test(c)) ||
    cs[0] ||
    "話しかける"
  );
}

async function playToWin() {
  await engine.startAdventure();
  let guard = 0;
  let sawFinalButton = false;
  let sawBoss = false;
  while (guard++ < 80) {
    const s = engine.getState();
    if (s.phase === "epilogue") break;
    if (s.phase === "road") {
      const n = nextBattleNumber(s);
      if (n >= PACING.totalEncounters) sawFinalButton = true;
      await engine.advance();
    } else if (s.phase === "encounter") {
      if (s.encounter?.isBoss) sawBoss = true;
      // 「退く」は逃走にしないこと（最終戦ループ防止）
      if (s.encounter?.isBoss && s.encounter.actionsTaken === 0) {
        await engine.chooseAction("退く");
        const after = engine.getState();
        assert.equal(
          after.phase,
          "encounter",
          "退く must not flee the climax battle"
        );
        assert.ok(after.encounter, "still in boss encounter after 退く");
      }
      await engine.chooseAction(pickWinChoice(engine.getState()));
    } else if (
      s.phase === "resolve_wait" ||
      s.phase === "event" ||
      s.phase === "ending"
    ) {
      await new Promise((r) => setTimeout(r, 10));
    } else {
      throw new Error(`unexpected phase ${s.phase}`);
    }
  }
  const s = engine.getState();
  assert.equal(s.phase, "epilogue", `expected epilogue, got ${s.phase}`);
  assert.equal(s.ending, "win");
  assert.equal(s.cleared, true);
  assert.ok(sawFinalButton, "should pass through 最終の影へ進む");
  assert.ok(sawBoss, "should fight boss");
  assert.ok(s.story.some((e) => e.kind === "ending"));
  // 挨絵は epilogue 後に非同期で終わることがあるので、短く待つ
  for (let i = 0; i < 50; i++) {
    if (
      !engine
        .getState()
        .story.some((e) => e.kind === "image" && e.status === "pending")
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(
    !engine
      .getState()
      .story.some((e) => e.kind === "image" && e.status === "pending"),
    "pending images should settle after epilogue"
  );
  return engine.getState();
}

async function withImages(on) {
  store.clear();
  if (on) {
    image.setImageStubMode(true);
    await image.loadImageModel(() => {});
    engine.setImagesEnabled(true);
  } else {
    engine.setImagesEnabled(false);
  }
  return playToWin();
}

// --- 絵OFF ---
const off = await withImages(false);
assert.ok(off.encounterIndex >= PACING.totalEncounters);
console.log("OK — full journey win (images OFF)");

// --- 絵ON ---
const on = await withImages(true);
assert.ok(on.story.some((e) => e.kind === "image" && e.status === "ready"));
console.log("OK — full journey win (images ON)");

// --- pending セーブが UI ロックしない ---
store.clear();
engine.setImagesEnabled(true);
image.setImageStubMode(true);
await image.loadImageModel(() => {});
await engine.startAdventure();
await engine.advance();
const mid = engine.getState();
mid.story.push({
  kind: "image",
  id: "stuck-test",
  status: "pending",
  prompt: "x",
  alt: "x",
  src: "",
  at: Date.now(),
});
// 道に戻した状態を偽装
mid.phase = "road";
mid.encounter = null;
mid.encounterIndex = 3;
engine.save();
const raw = JSON.parse(store.get(SAVE_KEY));
assert.ok(
  !(raw.story || []).some((e) => e.kind === "image" && e.status === "pending"),
  "save must not persist pending"
);
// startAdventure() は save を上書きするので、load のみ
assert.equal(engine.load(), true);
const loaded = engine.getState();
assert.ok(
  !loaded.story.some((e) => e.kind === "image" && e.status === "pending"),
  "load clears pending"
);
assert.equal(loaded.phase, "road");
assert.equal(loaded.encounterIndex, 3);
await engine.advance();
assert.equal(engine.getState().phase, "encounter");
assert.equal(engine.getState().encounter?.isBoss, true);
console.log("OK — pending save/load does not block 最終の影へ進む");

// --- ボス逃走は lose エンディング（ボタン永久ループしない） ---
store.clear();
engine.setImagesEnabled(false);
await engine.startAdventure();
// 3戦勝ちまで
let g = 0;
while (g++ < 40) {
  const s = engine.getState();
  if (s.encounterIndex >= 3 && s.phase === "road") break;
  if (s.phase === "road") await engine.advance();
  else if (s.phase === "encounter") await engine.chooseAction(pickWinChoice(s));
  else await new Promise((r) => setTimeout(r, 5));
}
await engine.advance();
assert.equal(engine.getState().encounter?.isBoss, true);
await engine.chooseAction("逃げる");
const fled = engine.getState();
assert.equal(fled.phase, "epilogue");
assert.equal(fled.ending, "lose");
assert.equal(fled.gameOver, true);
console.log("OK — boss flee closes story (no 最終 loop)");

console.log("OK — all full-journey tests passed");
