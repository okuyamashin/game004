/**
 * Node 上でスタブLLM付きのゲーム進行を検証（WebGPU不要）
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

// localStorage polyfill
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const { extractJson, peekNarration, setStubMode } = await import(
  pathToFileURL(path.join(root, "js/llm.js")).href
);
const engine = await import(pathToFileURL(path.join(root, "js/engine.js")).href);
const { PACING, CLAMPS } = await import(
  pathToFileURL(path.join(root, "js/data.js")).href
);

setStubMode(true);

// --- extractJson / peekNarration ---
assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
assert.equal(peekNarration('{"narration":"こんにちは世界"}'), "こんにちは世界");
assert.ok(peekNarration('{"narration":"途中まで').startsWith("途中"));

await engine.startAdventure();
let s = engine.getState();
assert.equal(s.version, 6);
assert.equal(s.encounterIndex, 0);
assert.equal(s.player.weapon.name, "木の枝");
assert.equal(s.player.junk.length, 0);

// 装備置換
engine.applyEffects(
  { newWeapon: { name: "試験剣", atk: 9 } },
  { discardLine: "古い枝を捨てた。" }
);
s = engine.getState();
assert.equal(s.player.weapon.name, "試験剣");
assert.equal(s.player.weapon.atk, 9);
assert.ok(s.story.some((e) => e.kind === "discard"));

// ガラクタは無限
engine.applyEffects({ junk: ["A", "B", "C"] });
s = engine.getState();
assert.equal(s.player.junk.length, 3);

// HP 差分はクランプされる（-999 → 下限下限）
const hpBefore = s.player.hp;
engine.applyEffects({ hp: -999 });
s = engine.getState();
assert.equal(s.player.hp, hpBefore + CLAMPS.hpDelta[0]);
engine.applyEffects({ hp: 5 });
s = engine.getState();
assert.ok(s.player.hp <= s.player.maxHp);

// 複数回削れば 0 になり得る
for (let i = 0; i < 10; i++) engine.applyEffects({ hp: -30 });
s = engine.getState();
assert.equal(s.player.hp, 0);

await engine.startAdventure();

// 1戦クリア相当をスタブで回す
await engine.advance();
s = engine.getState();
assert.equal(s.phase, "encounter");
assert.ok(s.encounter?.monster?.name);
assert.ok(s.story.some((e) => e.kind === "narration"));
assert.ok(s.streamingText === "");

const choice = s.encounter.choices[0];
await engine.chooseAction(choice);
s = engine.getState();
// スタブの「斬る」系は複数ターンのことも／即勝利のことも
while (s.phase === "encounter" && s.encounter) {
  await engine.chooseAction(s.encounter.choices[0] || "斬る");
  s = engine.getState();
  if (s.phase === "epilogue") break;
}
assert.ok(["road", "epilogue", "encounter"].includes(s.phase));

// 強制的に残りをスタブ戦闘で消化（最大安全ループ）
let guard = 0;
while (s.phase !== "epilogue" && guard++ < 40) {
  if (s.phase === "road") {
    await engine.advance();
  } else if (s.phase === "encounter") {
    const c =
      s.encounter.choices.find((x) => /話|問|譲|差/.test(x)) ||
      s.encounter.choices[0] ||
      "話しかける";
    await engine.chooseAction(c);
  } else if (s.phase === "resolve_wait" || s.phase === "event" || s.phase === "ending") {
    // wait for async settle
    await new Promise((r) => setTimeout(r, 20));
  } else {
    break;
  }
  s = engine.getState();
}

assert.equal(s.phase, "epilogue", `expected epilogue, got ${s.phase}`);
assert.ok(s.ending === "win" || s.ending === "lose");
assert.ok(s.story.some((e) => e.kind === "ending"));
const plain = engine.storyPlainText();
assert.ok(plain.includes("影のほこら") || plain.length > 80);

// セーブ／ロード
engine.save();
const ok = engine.load();
assert.equal(ok, true);

assert.equal(PACING.totalEncounters, 4);
assert.ok(CLAMPS.maxNarrationLen >= 400);

console.log("OK — stub journey reached epilogue:", s.ending);
console.log("story lines:", s.story.length, "junk:", s.player.junk.length);
