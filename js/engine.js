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
import * as image from "./image.js";

/** 挨絵を描くか（UI がセット）。失敗してもゲームは続行。 */
let imagesEnabled = false;

export function setImagesEnabled(on) {
  imagesEnabled = !!on;
}

export function getImagesEnabled() {
  return imagesEnabled;
}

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

function capMonsterHp(rawHp, { boss = false } = {}) {
  const atk = Math.max(1, totalAtk(state.player));
  const factor = boss ? PACING.bossHpAtkFactor : PACING.monsterHpAtkFactor;
  const maxHp = Math.max(12, Math.round(atk * factor));
  const minHp = Math.max(8, Math.round(atk * 1.1));
  return clamp(rawHp, [minHp, maxHp], Math.round((minHp + maxHp) / 2));
}

function validateEncounter(parsed) {
  if (!parsed?.monster || typeof parsed.monster !== "object") return null;
  const choices = Array.isArray(parsed.choices)
    ? parsed.choices
        .map((c) => sanitizeText(c, CLAMPS.maxChoiceLen))
        .filter(Boolean)
    : [];
  if (!parsed.narration || choices.length < 1) return null;
  const boss = isBossBattle(state);
  const hp = capMonsterHp(parsed.monster.hp, { boss });
  return {
    narration: sanitizeText(parsed.narration, CLAMPS.maxNarrationLen),
    imagePrompt: sanitizeText(parsed.imagePrompt || "", 180),
    monster: {
      name: sanitizeText(parsed.monster.name, CLAMPS.maxNameLen) || "無名の影",
      hp,
      maxHp: hp,
      atk: clamp(parsed.monster.atk, CLAMPS.monsterAtk, 8),
      desc: sanitizeText(parsed.monster.desc, CLAMPS.maxDescLen) || "……",
    },
    choices: choices.slice(0, CLAMPS.maxChoices),
  };
}

/** Qwen の効果を短い戦闘向けに補正（最低ダメージ・手数上限） */
function enforceShortCombat(validated, { actionIndex, escapedIntent }) {
  const mon = state.encounter?.monster;
  if (!mon || !validated) return validated;
  const effects = { ...(validated.effects || {}) };

  if (escapedIntent) {
    validated.combatOver = true;
    validated.escaped = true;
    validated.victory = false;
    validated.effects = effects;
    return validated;
  }

  const atk = Math.max(1, totalAtk(state.player));
  const minLoss = Math.max(
    4,
    Math.ceil(atk * PACING.minMonsterHpLossFactor),
    Math.ceil((mon.maxHp || mon.hp) / PACING.maxActionsPerCombat)
  );
  let loss = effects.monsterHp != null ? -Number(effects.monsterHp) : 0;
  if (!(loss > 0)) loss = 0;
  if (loss < minLoss) {
    effects.monsterHp = -minLoss;
  }

  const projected = mon.hp + (effects.monsterHp || 0);
  if (projected <= 0) {
    validated.combatOver = true;
    validated.victory = true;
    validated.escaped = false;
  }

  // 3手目は必ず決着（生存していれば勝利）
  if (actionIndex >= PACING.maxActionsPerCombat) {
    validated.combatOver = true;
    if (!validated.escaped) {
      validated.victory = true;
      const need = mon.hp;
      if (need > 0) {
        const cur = effects.monsterHp != null ? Number(effects.monsterHp) : 0;
        effects.monsterHp = Math.min(cur, -need);
      }
    }
  }

  validated.effects = effects;
  return validated;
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
  const hp = capMonsterHp(boss ? 40 : 20, { boss });
  return {
    narration: boss
      ? "道の終わりに、影の守護者が立っていた。言葉少なめの保険の章。"
      : `第${n}の敵——『一般的な影』が現れた。語り手が黙ったときの控え。`,
    imagePrompt: boss
      ? "crowned shadow guardian on a broken road, dark fantasy"
      : "featureless shadow figure on a misty path, dark fantasy",
    monster: boss
      ? {
          name: "影の守護者",
          hp,
          maxHp: hp,
          atk: 14,
          desc: "一本道の終点を守る影。",
        }
      : {
          name: "一般的な影",
          hp,
          maxHp: hp,
          atk: 8,
          desc: "特徴がないのが特徴。",
        },
    choices: ["斬る", "話しかける", "ガラクタを使う", "退く"],
  };
}

function forceFinaleNarration(name) {
  return `三度の息のあと、『${name}』は物語の余白へ溶ける。決着は短く、道はまた一本だけ残った。`;
}

function fallbackResolve(choice) {
  const mon = state.encounter?.monster;
  const dmg = Math.max(1, totalAtk(state.player) - 2);
  const hit = Math.max(1, (mon?.atk || 8) - totalDef(state.player));
  if (/逃|離脱|逃げ/.test(choice)) {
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

const ILLUST_TIMEOUT_MS = 120000;

function markImageStatus(id, patch, { onlyIfPending = false } = {}) {
  state.story = state.story.map((e) => {
    if (e.id !== id) return e;
    if (onlyIfPending && e.status !== "pending") return e;
    return { ...e, ...patch };
  });
}

/** pending のまま残った挨絵を error にして UI ロックを外す */
export function clearStuckIllustrations(reason = "挨絵を打ち切りました") {
  let changed = false;
  state.story = (state.story || []).map((e) => {
    if (e.kind === "image" && e.status === "pending") {
      changed = true;
      return { ...e, status: "error", progress: reason, src: "" };
    }
    return e;
  });
  if (changed) emit();
  return changed;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label || "処理"}がタイムアウトしました`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function maybeDrawIllustration({ imagePrompt, label, alt }) {
  if (!imagesEnabled || !image.isImageReady()) return;
  const prompt = image.buildImagePrompt(imagePrompt, label);
  const id = `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  state.story = [
    ...state.story,
    {
      kind: "image",
      id,
      status: "pending",
      prompt,
      alt: alt || label || "illustration",
      src: "",
      at: Date.now(),
    },
  ];
  emit();
  try {
    const res = await withTimeout(
      image.generateIllustration(prompt, {
        label,
        onProgress: (msg) => {
          const entry = state.story.find((e) => e.id === id);
          if (entry) entry.progress = msg;
          emit();
        },
      }),
      ILLUST_TIMEOUT_MS,
      "挨絵"
    );
    markImageStatus(
      id,
      { status: "ready", src: res.dataUrl, progress: "" },
      { onlyIfPending: true }
    );
  } catch (e) {
    markImageStatus(
      id,
      {
        status: "error",
        progress: String(e.message || e),
        src: "",
      },
      { onlyIfPending: true }
    );
  }
  emit();
}

async function writeEnding(kind) {
  state.phase = "ending";
  state.ending = kind;
  if (kind === "win") state.cleared = true;
  if (kind === "lose") state.gameOver = true;
  clearStuckIllustrations();
  emit();

  let raw = "";
  let title = kind === "win" ? "終章" : "途切れ";
  let narration = "";
  let imagePrompt = "";
  try {
    const res = await llm.generateEnding(state, kind, {
      onStream: (_raw, peek) => setStream(peek),
    });
    raw = res.raw;
    if (res.parsed?.narration) {
      narration = sanitizeText(res.parsed.narration, CLAMPS.maxEndingLen);
      if (res.parsed.title) title = sanitizeText(res.parsed.title, 40) || title;
      imagePrompt = sanitizeText(res.parsed.imagePrompt || "", 180);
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
  // 挨絵完了を待たず epilogue に進める（SD-Turbo ハングで終章 UI が死ぬのを防ぐ）
  state.phase = "epilogue";
  emit();
  save();
  void maybeDrawIllustration({
    imagePrompt:
      imagePrompt ||
      (kind === "win"
        ? "lonely traveler at the end of a foggy road, morning light"
        : "fallen traveler in mist, broken path, quiet ending"),
    label: title,
    alt: title,
  }).catch(() => {
    clearStuckIllustrations("終章の挨絵に失敗しました");
  });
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
  if (state.cleared || state.gameOver) {
    if (state.phase !== "epilogue") {
      await writeEnding(state.ending === "lose" ? "lose" : "win");
    }
    return;
  }
  // pending 挨絵でボタンが死ぬのを防ぐ
  clearStuckIllustrations();
  if (state.phase !== "road") {
    // 遭遇生成の途中で中断された等：道に戻して再試行可能に
    if (state.phase === "encounter" && !state.encounter) {
      state.phase = "road";
      emit();
    } else {
      return;
    }
  }
  if (state.encounterIndex >= PACING.totalEncounters) {
    try {
      await writeEnding("win");
    } catch (e) {
      appendStory(
        "note",
        `終章の生成に失敗したため、控えの結びを使います。（${e.message || e}）`
      );
      state.cleared = true;
      state.ending = "win";
      state.phase = "epilogue";
      const fb = fallbackEnding("win");
      appendStory("title", fb.title);
      appendStory("ending", fb.narration);
      emit();
      save();
    }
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

  try {
    await beginEncounter();
  } catch (e) {
    clearStuckIllustrations();
    // 最終戦を含む遭遇開始失敗でも、フォールバック遭遇を必ず出す
    if (!state.encounter || state.phase !== "encounter") {
      const boss = isBossBattle(state);
      const battleNo = nextBattleNumber(state);
      const validated = fallbackEncounter(boss, battleNo);
      appendStory(
        "note",
        `語り手が詰まったため控えの遭遇を使います。（${e.message || e}）`
      );
      appendStory("narration", validated.narration);
      state.encounter = {
        ...validated,
        isBoss: boss,
        battleNo,
        actionsTaken: 0,
        monster: { ...validated.monster },
      };
      state.phase = "encounter";
      emit();
      save();
    }
  }
}

export async function beginEncounter() {
  if (state.cleared || state.gameOver) return;
  clearStuckIllustrations();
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
    actionsTaken: 0,
    monster: { ...validated.monster },
  };
  state.phase = "encounter";
  emit();
  save();
  // 挨絵は文章・選択肢の後ろで非同期（完了待ちで最終戦が死ぬのを防ぐ）
  void maybeDrawIllustration({
    imagePrompt: validated.imagePrompt,
    label: validated.monster.name,
    alt: validated.monster.name,
  }).catch(() => {
    clearStuckIllustrations("挨絵に失敗しました");
  });
}

export async function chooseAction(choiceText) {
  if (state.phase !== "encounter" || !state.encounter) return;
  const choice = sanitizeText(choiceText, CLAMPS.maxChoiceLen);
  if (!choice) return;

  appendStory("action", choice);
  state.phase = "resolve_wait";
  state.encounter.actionsTaken = (state.encounter.actionsTaken || 0) + 1;
  const actionIndex = state.encounter.actionsTaken;
  // 「退く」「間合い」は戦術移動。逃走は逃/離脱/走る系のみ（最終戦ループ防止）
  const escapedIntent = /逃|離脱|走って逃|逃げ/.test(choice);
  emit();

  let raw = "";
  let validated = null;
  const resolveOpts = {
    actionIndex,
    maxActions: PACING.maxActionsPerCombat,
    forceFinale: actionIndex >= PACING.maxActionsPerCombat && !escapedIntent,
  };
  try {
    const first = await llm.resolveAction(state, choice, {
      onStream: (_r, peek) => setStream(peek),
      ...resolveOpts,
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
        ...resolveOpts,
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

  validated = enforceShortCombat(validated, { actionIndex, escapedIntent });

  // 3手目強制決着で narration が弱い／未決着語りのとき締めを補う
  if (
    actionIndex >= PACING.maxActionsPerCombat &&
    validated.combatOver &&
    validated.victory &&
    !escapedIntent
  ) {
    const monName = state.encounter?.monster?.name || "影";
    if (!validated.narration || validated.narration.length < 12) {
      validated.narration = forceFinaleNarration(monName);
    } else if (!/倒|散|溶|消|決着|終わ/.test(validated.narration)) {
      validated.narration =
        sanitizeText(validated.narration, CLAMPS.maxNarrationLen - 80) +
        " " +
        forceFinaleNarration(monName);
    }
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
        try {
          await writeEnding("win");
        } catch (e) {
          appendStory(
            "note",
            `終章に失敗したため控えを使います。（${e.message || e}）`
          );
          state.cleared = true;
          state.ending = "win";
          state.phase = "epilogue";
          const fb = fallbackEnding("win");
          appendStory("title", fb.title);
          appendStory("ending", fb.narration);
          emit();
          save();
        }
        return;
      }
      state.phase = "road";
    } else if (wasBoss) {
      // 最終戦からの逃走でも物語を閉じる（「最終の影へ進む」永久ループ防止）
      appendStory(
        "note",
        "終点の影から身をひるがえした。一本道に戻り道はない。旅はここで途切れる。"
      );
      try {
        await writeEnding("lose");
      } catch (e) {
        state.gameOver = true;
        state.ending = "lose";
        state.phase = "epilogue";
        const fb = fallbackEnding("lose");
        appendStory("title", fb.title);
        appendStory("ending", fb.narration);
        emit();
        save();
      }
      return;
    } else {
      // 逃走など：戦闘カウントは進めない（ボス前は再挑戦可）
      appendStory("note", "その場を離れた。道はまだ前にしか続いていない。");
      state.phase = "road";
    }
  } else {
    const next =
      validated.nextChoices.length >= 2
        ? validated.nextChoices
        : ["斬る", "間合いを取る", "ガラクタを使う", "様子を見る"];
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
      if (e.kind === "image") {
        if (e.status === "ready") return `［挨絵: ${e.alt || e.prompt || "illustration"}］`;
        if (e.status === "pending") return `［挨絵を描いています…］`;
        if (e.status === "error") return `［挨絵失敗］`;
        return "";
      }
      if (e.kind === "event") return e.text;
      if (e.kind === "ending") return e.text;
      return e.text;
    })
    .filter(Boolean)
    .join("\n\n");
}

function entryPlainLine(e) {
  if (!e) return "";
  if (e.kind === "title") return `◆ ${e.text}`;
  if (e.kind === "action") return `＞ ${e.text}`;
  if (e.kind === "note") return `（${e.text}）`;
  if (e.kind === "discard") return `※ ${e.text}`;
  if (e.kind === "image") return "";
  return e.text || "";
}

function entryHtmlBlock(e, escape) {
  if (e.kind === "title") return `<h2>${escape(e.text)}</h2>`;
  if (e.kind === "action") return `<p class="action">＞ ${escape(e.text)}</p>`;
  if (e.kind === "note") return `<p class="note">（${escape(e.text)}）</p>`;
  if (e.kind === "discard") return `<p class="discard">※ ${escape(e.text)}</p>`;
  return `<p>${escape(e.text)}</p>`;
}

/**
 * HTML 書き出し（挨絵 dataURL 付き）。
 * note.com 向けに、セクション文章コピー／画像を PNG でクリップボードへコピーするボタンを埋め込む。
 */
export function storyHtmlDocument() {
  const escape = (s) =>
    String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const escapeAttr = (s) =>
    escape(s).replace(/'/g, "&#39;");
  const escapeTextarea = (s) =>
    escape(s).replace(/<\/textarea/gi, "&lt;/textarea");

  const parts = [];
  let sectionBuf = [];
  let sectionIdx = 0;
  let imageIdx = 0;

  const flushSection = () => {
    if (!sectionBuf.length) return;
    const plain = sectionBuf
      .map(entryPlainLine)
      .filter(Boolean)
      .join("\n\n");
    const html = sectionBuf.map((e) => entryHtmlBlock(e, escape)).join("\n");
    const id = `sec-${sectionIdx++}`;
    parts.push(`<section class="text-section" id="${id}">
${html}
<div class="copy-bar no-print">
<button type="button" class="btn-copy-text" data-target="${id}">文章をコピー</button>
<span class="copy-msg" hidden></span>
</div>
<textarea class="copy-src" id="${id}-text" hidden>${escapeTextarea(plain)}</textarea>
</section>`);
    sectionBuf = [];
  };

  for (const e of state.story) {
    if (e.kind === "image") {
      flushSection();
      if (e.status === "ready" && e.src) {
        const id = `img-${imageIdx++}`;
        parts.push(`<figure class="illust" id="${id}">
<img src="${e.src}" alt="${escapeAttr(e.alt || "")}" />
${e.alt ? `<figcaption>${escape(e.alt)}</figcaption>` : ""}
<div class="copy-bar no-print">
<button type="button" class="btn-copy-image" data-img="${id}">画像をコピー</button>
<a class="dl-fallback" hidden download="${id}.png" href="#">PNGを保存</a>
<span class="copy-msg" hidden></span>
</div>
</figure>`);
      }
      continue;
    }
    sectionBuf.push(e);
  }
  flushSection();

  const wholePlain = storyPlainText();

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>newQ story</title>
<style>
body{font-family:"Hiragino Mincho ProN","Yu Mincho",serif;max-width:40rem;margin:2rem auto;line-height:1.85;padding:0 1rem;color:#1c1915;background:#faf7f1}
h1{font-size:1.6rem;color:#8b3a2a}
h2{font-size:1.2rem;color:#8b3a2a;margin:1.4rem 0 .6rem}
img{max-width:100%;height:auto;border:1px solid #c9c0b0;display:block}
figcaption{color:#5c564c;font-size:.9rem;margin-top:.35rem}
.action{color:#a85b3d}.note{color:#5c564c}.discard{font-style:italic;color:#6a4a3a}
.text-section{margin:0 0 1.2rem}
.illust{margin:1.2rem 0 1.4rem;padding:0}
.copy-bar{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin-top:.55rem}
.copy-bar button,.copy-bar a{font:inherit;font-size:.85rem;padding:.35rem .7rem;border:1px solid #c9c0b0;background:#fff;color:#1c1915;cursor:pointer;text-decoration:none;border-radius:0}
.copy-bar button:hover,.copy-bar a:hover{border-color:#8b3a2a;color:#8b3a2a}
.copy-msg{font-size:.82rem;color:#3d5a45}
.copy-msg.err{color:#7a2e22}
.toolbar-top{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:0 0 1.2rem;padding-bottom:.8rem;border-bottom:1px solid #c9c0b0}
.hint{font-size:.85rem;color:#5c564c;margin:0 0 1rem;line-height:1.6}
@media print{
  .no-print{display:none!important}
  body{background:#fff;max-width:none}
}
</style>
</head>
<body>
<h1>newQ</h1>
<p class="hint no-print">note.com などへは、文章と画像を交互にコピーして貼り付けてください。画像はクリップボードへ PNG でコピーします（ブラウザが拒否した場合は「PNGを保存」が出ます）。<code>file://</code> で開いても動くことが多いですが、動かないときはローカルサーバ経由で開いてください。</p>
<div class="toolbar-top no-print">
<button type="button" id="btn-copy-all">全文をコピー</button>
<span class="copy-msg" id="msg-all" hidden></span>
</div>
<textarea id="all-text" hidden>${escapeTextarea(wholePlain)}</textarea>
${parts.join("\n")}
<script>
(function () {
  function showMsg(el, text, isErr) {
    if (!el) return;
    el.hidden = false;
    el.textContent = text;
    el.classList.toggle("err", !!isErr);
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.hidden = true; }, 2500);
  }

  function canClipboardWrite() {
    return !!(window.isSecureContext && navigator.clipboard && (navigator.clipboard.write || navigator.clipboard.writeText));
  }

  async function copyText(text, msgEl) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        if (!document.execCommand("copy")) throw new Error("execCommand failed");
        ta.remove();
      }
      showMsg(msgEl, "コピーしました", false);
    } catch (e) {
      showMsg(msgEl, "コピーできませんでした", true);
    }
  }

  function dataUrlToPngBlob(dataUrl) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        try {
          var cv = document.createElement("canvas");
          cv.width = img.naturalWidth || img.width;
          cv.height = img.naturalHeight || img.height;
          var ctx = cv.getContext("2d");
          ctx.drawImage(img, 0, 0);
          cv.toBlob(function (blob) {
            if (blob) resolve(blob);
            else reject(new Error("toBlob failed"));
          }, "image/png");
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = function () { reject(new Error("image load failed")); };
      img.src = dataUrl;
    });
  }

  async function copyImageFromFig(fig, msgEl, dlLink) {
    var img = fig.querySelector("img");
    if (!img || !img.src) {
      showMsg(msgEl, "画像がありません", true);
      return;
    }
    try {
      if (!window.isSecureContext || !navigator.clipboard || !navigator.clipboard.write || typeof ClipboardItem === "undefined") {
        throw new Error("clipboard unavailable");
      }
      var pngBlob = await dataUrlToPngBlob(img.src);
      var item = new ClipboardItem({ "image/png": pngBlob });
      await navigator.clipboard.write([item]);
      showMsg(msgEl, "コピーしました", false);
      if (dlLink) dlLink.hidden = true;
    } catch (e) {
      try {
        var blob = await dataUrlToPngBlob(img.src);
        var url = URL.createObjectURL(blob);
        if (dlLink) {
          dlLink.href = url;
          dlLink.hidden = false;
          dlLink.textContent = "PNGを保存";
        }
        showMsg(msgEl, "クリップボード不可。下の保存リンクを使ってください", true);
      } catch (e2) {
        showMsg(msgEl, "コピーに失敗しました", true);
      }
    }
  }

  document.getElementById("btn-copy-all").addEventListener("click", function () {
    var t = document.getElementById("all-text");
    copyText(t ? t.value : "", document.getElementById("msg-all"));
  });

  document.querySelectorAll(".btn-copy-text").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var id = btn.getAttribute("data-target");
      var ta = document.getElementById(id + "-text");
      var bar = btn.parentElement;
      copyText(ta ? ta.value : "", bar ? bar.querySelector(".copy-msg") : null);
    });
  });

  document.querySelectorAll(".btn-copy-image").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var id = btn.getAttribute("data-img");
      var fig = document.getElementById(id);
      var bar = btn.parentElement;
      var msg = bar ? bar.querySelector(".copy-msg") : null;
      var dl = bar ? bar.querySelector(".dl-fallback") : null;
      copyImageFromFig(fig, msg, dl);
    });
  });
})();
<\/script>
</body>
</html>`;
}

function stripImagesForSave(s) {
  return {
    ...s,
    story: (s.story || []).map((e) => {
      if (e.kind !== "image") return e;
      // pending を残すとロード後に UI が永久ロックするため、必ず非 pending にする
      const status =
        e.status === "ready"
          ? "omitted"
          : e.status === "pending"
            ? "error"
            : e.status || "omitted";
      return {
        kind: "image",
        id: e.id,
        status,
        prompt: e.prompt,
        alt: e.alt,
        src: "",
        at: e.at,
        note: "挨絵はセーブ容量のため保存していません",
        progress: status === "error" ? "セーブ時に未完了だった挨絵" : e.progress,
      };
    }),
    streamingText: "",
  };
}

export function save() {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(stripImagesForSave(state)));
  } catch {
    /* ignore */
  }
}

export function load() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data?.player || (data.version !== 6 && data.version !== 5)) return false;
    state = data;
    state.version = 6;
    state.streamingText = "";
    // 旧セーブの pending 挨絵でボタンが死ぬのを防ぐ
    clearStuckIllustrations("ロード時に未完了の挨絵を打ち切りました");
    // 遭遇生成の途中セーブ（encounter なし）は道へ戻す
    if (state.phase === "encounter" && !state.encounter) {
      state.phase = "road";
    }
    if (state.phase === "ending" && (state.cleared || state.gameOver)) {
      state.phase = "epilogue";
    }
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
