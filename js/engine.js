/**
 * JSが所有: 状態・検証・クランプ・進行（全4戦）・勝敗・セーブ
 * Qwenが所有: 遭遇・選択肢・結果・道中・エンディング文
 */

import {
  CLAMPS,
  PACING,
  SAVE_KEY,
  createInitialState,
  isBossBattle,
  nextBattleNumber,
  totalAtk,
  totalDef,
} from "./data.js";
import * as llm from "./llm.js";

let state = createInitialState();
const listeners = new Set();

export function getState() {
  return state;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of listeners) fn(state);
}

function clamp(n, [lo, hi], fallback = 0) {
  const x = Number.isFinite(Number(n)) ? Number(n) : fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(x)));
}

function sanitizeText(s, maxLen) {
  let t = String(s ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .trim();
  if (/[\u4e00-\u9fff]{14,}/.test(t) && !/[ぁ-んァ-ン]/.test(t)) {
    t = t.replace(/[\u4e00-\u9fff]+/g, "…");
  }
  if (/^[A-Za-z0-9\s.,!?'"\-:]{50,}$/.test(t)) {
    t = "（言葉の霧が一瞬かかる——意味だけが残った）";
  }
  if (t.length > maxLen) t = t.slice(0, maxLen) + "…";
  return t;
}

function sanitizeItemName(s, max = CLAMPS.maxJunkNameLen) {
  const t = sanitizeText(s, max);
  if (!t || t === "null" || t === "undefined") return null;
  return t;
}

function appendStory(kind, text) {
  const t = sanitizeText(text, kind === "ending" ? CLAMPS.maxEndingLen : CLAMPS.maxNarrationLen);
  if (!t) return;
  state.story = [...state.story, { kind, text: t, at: Date.now() }];
}

function setStream(text) {
  state.streamingText = text || "";
  emit();
}

function clearStream() {
  state.streamingText = "";
}

function fallbackDiscard(oldName, slot) {
  return `なぜか『${oldName}』を道に捨てた。${slot}は一つしか持てない。言い訳は後で考える。`;
}

/** effects 適用。装備は常に置換＋捨て台詞 */
export function applyEffects(effects, { allowMonster = true, discardLine = "" } = {}) {
  const e = effects && typeof effects === "object" ? effects : {};
  const notes = [];

  if (e.hp != null) {
    const d = clamp(e.hp, CLAMPS.hpDelta, 0);
    state.player.hp = clamp(state.player.hp + d, [0, state.player.maxHp]);
    if (d) notes.push(`HP${d >= 0 ? "+" : ""}${d}`);
  }
  if (e.maxHp != null) {
    const d = clamp(e.maxHp, CLAMPS.maxHpDelta, 0);
    state.player.maxHp = clamp(state.player.maxHp + d, CLAMPS.playerMaxHp);
    state.player.hp = clamp(state.player.hp, [0, state.player.maxHp]);
    if (d) notes.push(`最大HP${d >= 0 ? "+" : ""}${d}`);
  }
  if (e.atk != null) {
    const d = clamp(e.atk, CLAMPS.atkDelta, 0);
    state.player.baseAtk = clamp(state.player.baseAtk + d, CLAMPS.baseAtk);
    if (d) notes.push(`素の攻撃${d >= 0 ? "+" : ""}${d}`);
  }
  if (e.def != null) {
    const d = clamp(e.def, CLAMPS.defDelta, 0);
    state.player.baseDef = clamp(state.player.baseDef + d, CLAMPS.baseDef);
    if (d) notes.push(`素の防御${d >= 0 ? "+" : ""}${d}`);
  }
  if (e.gold != null) {
    const d = clamp(e.gold, CLAMPS.goldDelta, 0);
    state.player.gold = clamp(state.player.gold + d, CLAMPS.playerGold);
    if (d) notes.push(`金${d >= 0 ? "+" : ""}${d}`);
  }
  if (e.exp != null) {
    const d = clamp(e.exp, CLAMPS.expDelta, 0);
    state.player.exp += Math.max(0, d);
    if (d) notes.push(`経験+${d}`);
    maybeLevelUp();
  }

  if (e.newWeapon && typeof e.newWeapon === "object") {
    const name = sanitizeItemName(e.newWeapon.name, CLAMPS.maxNameLen);
    const atk = clamp(e.newWeapon.atk, CLAMPS.weaponAtk, 1);
    if (name) {
      const old = state.player.weapon;
      state.player.weapon = { name, atk };
      const line =
        sanitizeText(discardLine, CLAMPS.maxDiscardLen) ||
        fallbackDiscard(old.name, "武器");
      appendStory("discard", line);
      notes.push(`武器→${name}(攻${atk})`);
    }
  }

  if (e.newArmor && typeof e.newArmor === "object") {
    const name = sanitizeItemName(e.newArmor.name, CLAMPS.maxNameLen);
    const def = clamp(e.newArmor.def, CLAMPS.armorDef, 0);
    if (name) {
      const old = state.player.armor;
      state.player.armor = { name, def };
      // 武器と同時入手時は discardLine を防具用フォールバックに
      const line = e.newWeapon
        ? fallbackDiscard(old.name, "防具")
        : sanitizeText(discardLine, CLAMPS.maxDiscardLen) ||
          fallbackDiscard(old.name, "防具");
      appendStory("discard", line);
      notes.push(`防具→${name}(防${def})`);
    }
  }

  if (Array.isArray(e.junk)) {
    for (const j of e.junk) {
      const name = sanitizeItemName(j);
      if (name) {
        state.player.junk = [...state.player.junk, name];
        notes.push(`ガラクタ:${name}`);
      }
    }
  }

  if (allowMonster && state.encounter?.monster && e.monsterHp != null) {
    const d = clamp(e.monsterHp, CLAMPS.monsterHpDelta, 0);
    state.encounter.monster.hp = clamp(state.encounter.monster.hp + d, [
      0,
      CLAMPS.monsterHp[1],
    ]);
    if (d) notes.push(`敵HP${d >= 0 ? "+" : ""}${d}`);
  }

  return notes;
}

function maybeLevelUp() {
  const need = 18 + (state.player.level - 1) * 12;
  if (state.player.exp >= need && state.player.level < 8) {
    state.player.exp -= need;
    state.player.level += 1;
    state.player.maxHp = clamp(state.player.maxHp + 6, CLAMPS.playerMaxHp);
    state.player.hp = clamp(state.player.hp + 6, [1, state.player.maxHp]);
    state.player.baseAtk = clamp(state.player.baseAtk + 1, CLAMPS.baseAtk);
    appendStory("note", `レベルが ${state.player.level} になった。`);
  }
}

function validateEncounter(parsed) {
  if (!parsed?.monster || typeof parsed.monster !== "object") return null;
  const choices = Array.isArray(parsed.choices)
    ? parsed.choices
        .map((c) => sanitizeText(c, CLAMPS.maxChoiceLen))
        .filter(Boolean)
    : [];
  if (!parsed.narration || choices.length < 1) return null;
  return {
    narration: sanitizeText(parsed.narration, CLAMPS.maxNarrationLen),
    monster: {
      name: sanitizeText(parsed.monster.name, CLAMPS.maxNameLen) || "無名の影",
      hp: clamp(parsed.monster.hp, CLAMPS.monsterHp, 24),
      atk: clamp(parsed.monster.atk, CLAMPS.monsterAtk, 8),
      desc: sanitizeText(parsed.monster.desc, CLAMPS.maxDescLen) || "……",
    },
    choices: choices.slice(0, CLAMPS.maxChoices),
  };
}

function validateResolve(parsed) {
  if (!parsed?.narration) return null;
  const next = Array.isArray(parsed.nextChoices)
    ? parsed.nextChoices
        .map((c) => sanitizeText(c, CLAMPS.maxChoiceLen))
        .filter(Boolean)
    : [];
  return {
    narration: sanitizeText(parsed.narration, CLAMPS.maxNarrationLen),
    discardLine: sanitizeText(parsed.discardLine || "", CLAMPS.maxDiscardLen),
    effects: parsed.effects && typeof parsed.effects === "object" ? parsed.effects : {},
    combatOver: !!parsed.combatOver,
    victory: !!parsed.victory,
    escaped: !!parsed.escaped,
    nextChoices: next.slice(0, CLAMPS.maxChoices),
  };
}

function fallbackEncounter(boss, n) {
  return {
    narration: boss
      ? "道の終わりに、影の守護者が立っていた。言葉少なめの保険の章。"
      : `第${n}の敵——『一般的な影』が現れた。語り手が黙ったときの控え。`,
    monster: boss
      ? {
          name: "影の守護者",
          hp: 90,
          atk: 14,
          desc: "一本道の終点を守る影。",
        }
      : {
          name: "一般的な影",
          hp: 24,
          atk: 8,
          desc: "特徴がないのが特徴。",
        },
    choices: ["斬る", "話しかける", "ガラクタを使う", "退く"],
  };
}

function fallbackResolve(choice) {
  const mon = state.encounter?.monster;
  const dmg = Math.max(1, totalAtk(state.player) - 2);
  const hit = Math.max(1, (mon?.atk || 8) - totalDef(state.player));
  if (/逃|退/.test(choice)) {
    return {
      narration: "霧のなかへ一歩ずれた。戦闘はうやむやに終わる。",
      discardLine: "",
      effects: { hp: -2 },
      combatOver: true,
      victory: false,
      escaped: true,
      nextChoices: [],
    };
  }
  const left = (mon?.hp || 10) - dmg;
  return {
    narration: `行動「${sanitizeText(choice, 20)}」。刃が通る。物語は機械的に進む。`,
    discardLine: "",
    effects: {
      monsterHp: -dmg,
      hp: -hit,
      exp: left <= 0 ? 10 : 3,
      gold: left <= 0 ? 4 : 0,
    },
    combatOver: left <= 0,
    victory: left <= 0,
    escaped: false,
    nextChoices: left <= 0 ? [] : ["さらに斬る", "間合いを取る", "退く"],
  };
}

function fallbackEnding(kind) {
  const p = state.player;
  if (kind === "win") {
    return {
      title: "終章",
      narration: `影は散った。旅人は『${p.weapon.name}』と『${p.armor.name}』を手に、ガラクタを${p.junk.length}個抱えて立っている。一本道はここで閉じる。`,
    };
  }
  return {
    title: "途切れ",
    narration: `力尽きた。袋のガラクタ（${p.junk.join("、") || "何もない"}）だけが残響する。『${p.weapon.name}』は道に落ちたまま、続きを書かない。`,
  };
}

async function writeEnding(kind) {
  state.phase = "ending";
  state.ending = kind;
  if (kind === "win") state.cleared = true;
  if (kind === "lose") state.gameOver = true;
  emit();

  let raw = "";
  let title = kind === "win" ? "終章" : "途切れ";
  let narration = "";
  try {
    const res = await llm.generateEnding(state, kind, {
      onStream: (_raw, peek) => setStream(peek),
    });
    raw = res.raw;
    if (res.parsed?.narration) {
      narration = sanitizeText(res.parsed.narration, CLAMPS.maxEndingLen);
      if (res.parsed.title) title = sanitizeText(res.parsed.title, 40) || title;
    }
  } catch (e) {
    raw = String(e.message || e);
  }
  clearStream();
  if (!narration) {
    const fb = fallbackEnding(kind);
    title = fb.title;
    narration = fb.narration;
    raw += "\n/* fallback ending */";
  }
  state.lastRawJson = raw;
  appendStory("title", title);
  appendStory("ending", narration);
  state.phase = "epilogue";
  emit();
  save();
}

function checkDeath() {
  if (state.player.hp <= 0) {
    state.player.hp = 0;
    return true;
  }
  return false;
}

export async function startAdventure() {
  state = createInitialState();
  emit();
  save();
}

/** 道を進む：任意で短い道中 → 次の戦闘 */
export async function advance() {
  if (state.phase !== "road" || state.cleared || state.gameOver) return;
  if (state.encounterIndex >= PACING.totalEncounters) {
    await writeEnding("win");
    return;
  }

  // 1〜3戦目の前に、時々短い非戦闘イベント
  const n = nextBattleNumber(state);
  if (n > 1 && n < PACING.totalEncounters && n % 2 === 0) {
    state.phase = "event";
    emit();
    let raw = "";
    let narration = "";
    let effects = {};
    let discardLine = "";
    try {
      const res = await llm.generateRoadEvent(state, {
        onStream: (_r, peek) => setStream(peek),
      });
      raw = res.raw;
      if (res.parsed?.narration) {
        narration = sanitizeText(res.parsed.narration, CLAMPS.maxNarrationLen);
        effects = res.parsed.effects || {};
        discardLine = res.parsed.discardLine || "";
      }
    } catch (e) {
      raw = String(e.message || e);
    }
    clearStream();
    if (!narration) {
      narration =
        "霧の合間に、誰かの落とし物だけが道にあった。旅人はそれをガラクタと呼ぶことにした。";
      effects = { junk: ["名もなき落とし物"] };
      raw += "\n/* fallback event */";
    }
    state.lastRawJson = raw;
    appendStory("event", narration);
    applyEffects(effects, { allowMonster: false, discardLine });
    if (checkDeath()) {
      await writeEnding("lose");
      return;
    }
    state.phase = "road";
    emit();
  }

  await beginEncounter();
}

export async function beginEncounter() {
  if (state.cleared || state.gameOver) return;
  const boss = isBossBattle(state);
  const n = nextBattleNumber(state);
  state.phase = "encounter";
  state.encounter = null;
  emit();

  let raw = "";
  let validated = null;
  try {
    const first = await llm.generateEncounter(state, {
      onStream: (_r, peek) => setStream(peek),
    });
    raw = first.raw;
    validated = validateEncounter(first.parsed);
    if (!validated) {
      const kept = sanitizeText(
        first.parsed?.narration || state.streamingText || "",
        CLAMPS.maxNarrationLen
      );
      if (kept) setStream(`${kept}\n\n（語り直しています…）`);
      const second = await llm.generateEncounter(state, {
        onStream: (_r, peek) =>
          setStream(
            kept
              ? `${kept}\n\n（語り直しています…）\n\n${peek || ""}`
              : peek
          ),
      });
      raw = `${first.raw || ""}\n\n==== engine-retry ====\n\n${second.raw || ""}`;
      validated = validateEncounter(second.parsed);
    }
  } catch (e) {
    raw = `ERROR: ${e.message || e}`;
  }
  clearStream();
  if (!validated) {
    validated = fallbackEncounter(boss, n);
    raw += "\n/* fallback encounter */\n" + JSON.stringify(validated, null, 2);
  }

  state.lastRawJson = raw;
  appendStory("narration", validated.narration);
  state.encounter = {
    ...validated,
    isBoss: boss,
    battleNo: n,
    monster: { ...validated.monster },
  };
  state.phase = "encounter";
  emit();
  save();
}

export async function chooseAction(choiceText) {
  if (state.phase !== "encounter" || !state.encounter) return;
  const choice = sanitizeText(choiceText, CLAMPS.maxChoiceLen);
  if (!choice) return;

  appendStory("action", choice);
  state.phase = "resolve_wait";
  emit();

  let raw = "";
  let validated = null;
  try {
    const first = await llm.resolveAction(state, choice, {
      onStream: (_r, peek) => setStream(peek),
    });
    raw = first.raw;
    validated = validateResolve(first.parsed);
    if (!validated) {
      const kept = sanitizeText(
        first.parsed?.narration || state.streamingText || "",
        CLAMPS.maxNarrationLen
      );
      if (kept) setStream(`${kept}\n\n（語り直しています…）`);
      const second = await llm.resolveAction(state, choice, {
        onStream: (_r, peek) =>
          setStream(
            kept
              ? `${kept}\n\n（語り直しています…）\n\n${peek || ""}`
              : peek
          ),
      });
      raw = `${first.raw || ""}\n\n==== engine-retry ====\n\n${second.raw || ""}`;
      validated = validateResolve(second.parsed);
    }
  } catch (e) {
    raw = `ERROR: ${e.message || e}`;
  }
  clearStream();
  if (!validated) {
    validated = fallbackResolve(choice);
    raw += "\n/* fallback resolve */\n" + JSON.stringify(validated, null, 2);
  }

  state.lastRawJson = raw;
  appendStory("narration", validated.narration);
  applyEffects(validated.effects, {
    allowMonster: true,
    discardLine: validated.discardLine,
  });

  if (state.encounter?.monster?.hp <= 0) {
    validated.combatOver = true;
    validated.victory = true;
  }

  if (checkDeath()) {
    state.encounter = null;
    await writeEnding("lose");
    return;
  }

  if (validated.combatOver) {
    const won = validated.victory || state.encounter.monster.hp <= 0;
    const wasBoss = state.encounter.isBoss;
    state.encounter = null;

    if (won) {
      state.encounterIndex += 1;
      appendStory(
        "note",
        wasBoss
          ? "最終の影が折れた。"
          : `戦いを終えた。（${state.encounterIndex}/${PACING.totalEncounters}）`
      );
      if (wasBoss || state.encounterIndex >= PACING.totalEncounters) {
        await writeEnding("win");
        return;
      }
      state.phase = "road";
    } else {
      // 逃走など：戦闘カウントは進めない（短い物語のため、ボス前は再挑戦可）
      appendStory("note", "その場を離れた。道はまだ前にしか続いていない。");
      state.phase = "road";
    }
  } else {
    const next =
      validated.nextChoices.length >= 2
        ? validated.nextChoices
        : ["斬る", "間合いを取る", "ガラクタを使う", "退く"];
    state.encounter = {
      ...state.encounter,
      choices: next,
    };
    state.phase = "encounter";
  }

  emit();
  save();
}

export function storyPlainText() {
  return state.story
    .map((e) => {
      if (e.kind === "title") return `\n◆ ${e.text}\n`;
      if (e.kind === "action") return `＞ ${e.text}`;
      if (e.kind === "note") return `（${e.text}）`;
      if (e.kind === "discard") return `※ ${e.text}`;
      if (e.kind === "event") return e.text;
      if (e.kind === "ending") return e.text;
      return e.text;
    })
    .join("\n\n");
}

export function save() {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(state));
  } catch {
    /* ignore */
  }
}

export function load() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data?.player || data.version !== 5) return false;
    state = data;
    state.streamingText = "";
    emit();
    return true;
  } catch {
    return false;
  }
}

export function clearSave() {
  localStorage.removeItem(SAVE_KEY);
  state = createInitialState();
  emit();
}

export { PACING, totalAtk, totalDef, nextBattleNumber };
