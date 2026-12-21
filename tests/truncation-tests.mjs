/**
 * 切断JSONの salvage / 再試行UX（物語の最初からやり直し防止）
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const llm = await import(pathToFileURL(path.join(root, "js/llm.js")).href);

const truncatedEncounter = `{
  "narration": "道の向こうで霧が人の形をした。旅人の木の枝が小さく鳴る。値札の影が近づいてきた。
  "monster": { "name": "値札の影", "hp": 28, "atk": 9, "desc": "割引シ`;

assert.equal(llm.extractJson(truncatedEncounter), null);
assert.equal(llm.looksTruncated(truncatedEncounter, "length"), true);
assert.equal(llm.looksTruncated(truncatedEncounter, "stop"), true);
assert.ok(!llm.isJsonStructurallyBalanced(truncatedEncounter));

const salvaged = llm.salvageTruncatedJson(truncatedEncounter, "encounter");
assert.ok(salvaged, "salvage should return something");
assert.ok(salvaged.parsed.narration.includes("霧が人の形"));
assert.equal(salvaged.parsed.monster.name, "霧の残滓"); // incomplete monster → default
assert.ok(Array.isArray(salvaged.parsed.choices));
assert.ok(salvaged.parsed.choices.length >= 2);

// narration だけ閉じていて後半が欠けたケース
const cutAfterNarration = `{"narration": "短い霧の一文。二文目もある。", "monster": {"name": "影", "hp": 10, "atk":`;
const s2 = llm.salvageTruncatedJson(cutAfterNarration, "encounter");
assert.ok(s2.parsed.narration.includes("短い霧"));
assert.ok(s2.parsed.monster);

// 完全なJSONは切断扱いしない
const ok = `{"narration":"完結。","monster":{"name":"A","hp":1,"atk":1,"desc":"d"},"choices":["斬る","逃げる"]}`;
assert.ok(llm.extractJson(ok));
assert.equal(llm.looksTruncated(ok, "stop"), false);

// simulateTruncatedChat: salvage で再試行せず、ストリームの peek が消えない
const peeks = [];
const sim = await llm.simulateTruncatedChat({
  truncatedRaw: truncatedEncounter,
  kind: "encounter",
  finishReason: "length",
  onStream: (_raw, peek) => peeks.push(peek),
});
assert.equal(sim.salvaged, true);
assert.equal(sim.retried, false);
assert.ok(sim.parsed.narration.includes("霧が人の形"));
assert.ok(peeks.some((p) => p.includes("霧が人の形")));
assert.ok(sim.raw.includes("attempt1"));
assert.ok(sim.raw.includes("salvage"));

// salvage 不能 → 再試行時に既出テキスト＋注記が残る
const peeks2 = [];
const garbage = '{"narration": "ここまで読めた一文。';
const retry = JSON.stringify({
  narration: "短く語り直した結末。影は去った。",
  monster: { name: "残響", hp: 20, atk: 7, desc: "短い影" },
  choices: ["斬る", "退く"],
});
// narration 未閉鎖かつ salvage でも monster 欠落 → fillDefaults で salvage 成功し得る
// 再試行パスを強制するため、narration キーすらないゴミを使う
const peeks3 = [];
const simRetry = await llm.simulateTruncatedChat({
  truncatedRaw: "{ this is not json at all and no narration key",
  kind: "encounter",
  finishReason: "length",
  retryRaw: retry,
  onStream: (_raw, peek) => peeks3.push(peek),
});
assert.equal(simRetry.retried, true);
assert.ok(peeks3.some((p) => p.includes(simRetry.retryNote)));
assert.ok(simRetry.parsed?.narration.includes("語り直した"));
assert.ok(simRetry.raw.includes("attempt1"));
assert.ok(simRetry.raw.includes("attempt2"));

// narration 途中切断 → salvage で保持（やり直しなし）
const peeks4 = [];
const mid = '{"narration": "旅人は立ち止まった。遠くだが';
const simMid = await llm.simulateTruncatedChat({
  truncatedRaw: mid,
  kind: "resolve",
  finishReason: "length",
  onStream: (_raw, peek) => peeks4.push(peek),
});
assert.equal(simMid.salvaged, true);
assert.equal(simMid.retried, false);
assert.ok(simMid.parsed.narration.includes("旅人は立ち止まった"));
assert.equal(simMid.parsed.combatOver, true); // resolve defaults

console.log("OK — truncation salvage / retry UX tests passed");
console.log("  salvaged narration sample:", salvaged.parsed.narration.slice(0, 40) + "…");
