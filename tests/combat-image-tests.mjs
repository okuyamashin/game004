/**
 * 短い戦闘の強制 + スタブ挨絵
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

const { PACING } = await import(pathToFileURL(path.join(root, "js/data.js")).href);
const llm = await import(pathToFileURL(path.join(root, "js/llm.js")).href);
const image = await import(pathToFileURL(path.join(root, "js/image.js")).href);
const engine = await import(pathToFileURL(path.join(root, "js/engine.js")).href);

assert.equal(PACING.maxActionsPerCombat, 3);

llm.setStubMode(true);
image.setImageStubMode(true);
engine.setImagesEnabled(true);
await image.loadImageModel(() => {});

// imagePrompt フォールバック
const p1 = image.buildImagePrompt("", "値札の影");
assert.ok(/値札の影/.test(p1) || /fantasy/i.test(p1));
assert.ok(p1.includes("illustration") || p1.length > 10);

const gen = await image.generateIllustration("a fog monster", { label: "霧" });
assert.ok(gen.dataUrl.startsWith("data:image/"));

await engine.startAdventure();
await engine.advance();
let s = engine.getState();
assert.equal(s.phase, "encounter");
const maxHp = s.encounter.monster.hp;
const atk = engine.totalAtk(s.player);
assert.ok(
  maxHp <= Math.ceil(atk * PACING.bossHpAtkFactor) + 1,
  `monster hp ${maxHp} should be capped vs atk ${atk}`
);
// 挨絵は遭遇提示後に非同期
for (let i = 0; i < 50; i++) {
  s = engine.getState();
  if (s.story.some((e) => e.kind === "image" && e.status === "ready")) break;
  await new Promise((r) => setTimeout(r, 20));
}
assert.ok(s.story.some((e) => e.kind === "image" && e.status === "ready"));

// 逃げ以外で手数以内に終わる
let actions = 0;
while (s.phase === "encounter" && actions < 10) {
  const choice =
    s.encounter.choices.find((c) => /斬|攻撃|全力/.test(c)) ||
    s.encounter.choices[0];
  await engine.chooseAction(choice);
  actions++;
  s = engine.getState();
}
assert.ok(actions <= PACING.maxActionsPerCombat, `actions=${actions}`);
assert.notEqual(s.phase, "encounter");

// セーブに画像バイトが入らない
engine.save();
const raw = store.get("kage-hokora-story-rpg-v6");
assert.ok(raw);
assert.ok(!/"src":"data:image\/jpeg;base64,[A-Za-z0-9+/]{50,}/.test(raw));

const html = engine.storyHtmlDocument();
assert.ok(html.includes("<html"));
assert.ok(html.includes("newQ"));

console.log("OK — short combat + stub image tests");
console.log("  first fight actions:", actions, "monsterMaxHp:", maxHp, "atk:", atk);
