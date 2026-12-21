/**
 * WebLLM — Qwen2.5 が物語と裁定を担当
 * JSON mode + schema。ナレーションはストリーム表示用に抽出可能。
 */

import {
  MODELS,
  ENCOUNTER_SCHEMA,
  RESOLVE_SCHEMA,
  EVENT_SCHEMA,
  ENDING_SCHEMA,
  PACING,
  IMAGE_PROMPT_HINT,
  buildContinuity,
  isBossBattle,
  nextBattleNumber,
  totalAtk,
  totalDef,
} from "./data.js";

let engine = null;
let loadedModelId = null;
let stubMode = false;

const SYSTEM_JA = `あなたは日本語の短編RPGの語り手兼ゲームマスターです。
出力は必ず1つのJSONオブジェクトのみ。説明文やコードフェンスは禁止。
narration は文学的だが簡潔に（基本2〜3文、最大でも4文）。雰囲気・五感・奇妙さを大切に。
近況の物語と整合させ、所持装備やガラクタを自然に織り込んでよい。
キー名はスキーマ通り。数値は整数。英語・中国語の長文は避ける。
JSONは途中で切れないよう、冗長な繰り返しを避けて必ず最後まで閉じてください。`;

const DEFAULT_MAX_TOKENS = 1000;
const RETRY_NOTE = "（語り直しています…）";

export function isStubMode() {
  return stubMode;
}

export function setStubMode(on) {
  stubMode = !!on;
  if (stubMode) {
    engine = null;
    loadedModelId = "STUB";
  }
}

export function getLoadedModelId() {
  return loadedModelId;
}

export async function checkWebGPU() {
  if (typeof navigator === "undefined" || !navigator.gpu) {
    return { ok: false, reason: "WebGPU 非対応" };
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { ok: false, reason: "アダプタなし" };
    return { ok: true, adapter };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

function hasShaderF16(adapter) {
  try {
    return !!adapter?.features?.has?.("shader-f16");
  } catch {
    return false;
  }
}

export async function loadModel(modelEntry, onProgress) {
  if (stubMode) {
    loadedModelId = "STUB";
    onProgress?.({ progress: 1, text: "スタブ語り手（テスト用）" });
    return { modelId: "STUB", stub: true };
  }
  const gpu = await checkWebGPU();
  if (!gpu.ok) {
    const err = new Error(
      "WebGPU が使えません。最新の Chrome / Edge を推奨します。"
    );
    err.code = "NO_WEBGPU";
    throw err;
  }
  const modelId = hasShaderF16(gpu.adapter) ? modelEntry.id : modelEntry.fallbackId;
  const webllm = await import("https://esm.run/@mlc-ai/web-llm@0.2.89");
  engine = await webllm.CreateMLCEngine(modelId, {
    initProgressCallback: (report) => {
      onProgress?.({
        progress: report.progress ?? 0,
        text: report.text || "読み込み中…",
      });
    },
  });
  loadedModelId = modelId;
  return { modelId, stub: false };
}

export function cleanModelText(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

export function extractJson(text) {
  const cleaned = cleanModelText(text);
  try {
    return JSON.parse(cleaned);
  } catch {
    /* continue */
  }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/** ストリーム中の不完全JSONから narration 文字列をできるだけ拾う */
export function peekNarration(partial) {
  const m = String(partial || "").match(
    /"narration"\s*:\s*"((?:\\.|[^"\\])*)"/
  );
  if (!m) {
    const open = String(partial || "").match(
      /"narration"\s*:\s*"((?:\\.|[^"\\])*)$/
    );
    if (!open) return "";
    try {
      return JSON.parse(`"${open[1]}"`);
    } catch {
      return open[1]
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
  }
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return m[1];
  }
}

/** 括弧・文字列が閉じているか（粗い検査） */
export function isJsonStructurallyBalanced(text) {
  const s = cleanModelText(text);
  const start = s.indexOf("{");
  if (start < 0) return false;
  let depthObj = 0;
  let depthArr = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depthObj++;
    else if (ch === "}") depthObj--;
    else if (ch === "[") depthArr++;
    else if (ch === "]") depthArr--;
    if (depthObj < 0 || depthArr < 0) return false;
  }
  return !inString && depthObj === 0 && depthArr === 0;
}

export function looksTruncated(text, finishReason) {
  if (finishReason === "length") return true;
  if (!text || !String(text).trim()) return true;
  if (extractJson(text)) return false;
  return !isJsonStructurallyBalanced(text);
}

/**
 * 途中切断JSONを閉じてパースを試みる。
 * だめでも narration が取れれば kind 向けデフォルトを埋めて返す。
 */
export function salvageTruncatedJson(text, kind = "resolve") {
  const cleaned = cleanModelText(text);
  const start = cleaned.indexOf("{");
  if (start < 0) {
    const narrationOnly = peekNarration(cleaned);
    if (!narrationOnly) return null;
    return {
      parsed: fillDefaultsForKind(kind, { narration: narrationOnly }),
      repairedRaw: null,
      usedDefaults: true,
    };
  }

  let s = cleaned.slice(start);
  let inString = false;
  let escape = false;
  const stack = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.length && stack[stack.length - 1] === ch) stack.pop();
    }
  }

  let repaired = s;
  if (inString) repaired += '"';
  // trailing comma cleanup before closers
  repaired = repaired.replace(/,\s*$/, "");
  while (stack.length) repaired += stack.pop();

  let parsed = null;
  try {
    parsed = JSON.parse(repaired);
  } catch {
    // さらに緩く: 末尾の不完全キーを切って閉じる
    const trimmed = repaired.replace(/,\s*"[^"]*"?\s*:?\s*"?[^"]*$/, "");
    const again = trimmed.replace(/,\s*$/, "") + (trimmed.includes("{") ? "" : "");
    try {
      let t = again;
      if (!t.trim().endsWith("}")) {
        const open = (t.match(/{/g) || []).length - (t.match(/}/g) || []).length;
        t += "}".repeat(Math.max(0, open));
      }
      parsed = JSON.parse(t);
      repaired = t;
    } catch {
      parsed = null;
    }
  }

  const narration = parsed?.narration || peekNarration(cleaned);
  if (!parsed && !narration) return null;

  const base = parsed && typeof parsed === "object" ? parsed : { narration };
  if (!base.narration && narration) base.narration = narration;

  return {
    parsed: fillDefaultsForKind(kind, base),
    repairedRaw: repaired,
    usedDefaults: !parsed || !parsed.narration,
  };
}

export function fillDefaultsForKind(kind, partial) {
  const narration =
    (partial && partial.narration) || "霧が一瞬、文章の続きを飲み込んだ。";
  if (kind === "encounter") {
    return {
      narration,
      monster: partial.monster || {
        name: "霧の残滓",
        hp: 24,
        atk: 8,
        desc: "途切れた文から生まれた影。",
      },
      choices:
        Array.isArray(partial.choices) && partial.choices.length
          ? partial.choices
          : ["斬る", "話しかける", "観察する", "退く"],
      imagePrompt: partial.imagePrompt || "",
      scene: partial.scene,
    };
  }
  if (kind === "event") {
    return {
      narration,
      effects: partial.effects || {},
      discardLine: partial.discardLine || "",
    };
  }
  if (kind === "ending") {
    return {
      title: partial.title || "途切れた終章",
      narration,
      imagePrompt: partial.imagePrompt || "",
    };
  }
  // resolve (default)
  return {
    narration,
    discardLine: partial.discardLine || "",
    effects: partial.effects || {},
    combatOver:
      typeof partial.combatOver === "boolean" ? partial.combatOver : true,
    victory: !!partial.victory,
    escaped: !!partial.escaped,
    nextChoices: Array.isArray(partial.nextChoices)
      ? partial.nextChoices
      : [],
  };
}

async function chatJson({
  user,
  schema,
  max_tokens = DEFAULT_MAX_TOKENS,
  temperature = 0.85,
  onStream,
  kind = "resolve",
}) {
  if (stubMode) throw new Error("STUB");
  if (!engine) throw new Error("モデル未ロード");

  const messages = [
    { role: "system", content: SYSTEM_JA },
    { role: "user", content: user },
  ];

  const runOnce = async (msgs, temp, tokenBudget, streamPeek) => {
    let raw = "";
    let finishReason = null;
    const req = {
      messages: msgs,
      temperature: temp,
      max_tokens: tokenBudget,
      stream: true,
      response_format: { type: "json_object", schema },
    };

    const consume = async (chunks) => {
      for await (const chunk of chunks) {
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta?.content || "";
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (delta) {
          raw += delta;
          const peek = peekNarration(raw);
          streamPeek?.(raw, peek);
        }
      }
    };

    try {
      const chunks = await engine.chat.completions.create(req);
      await consume(chunks);
    } catch {
      raw = "";
      finishReason = null;
      const chunks = await engine.chat.completions.create({
        ...req,
        response_format: { type: "json_object" },
      });
      await consume(chunks);
    }
    return { raw, finishReason };
  };

  const attemptLog = [];
  const first = await runOnce(messages, temperature, max_tokens, (raw, peek) => {
    onStream?.(raw, peek);
  });
  attemptLog.push({
    label: "attempt1",
    finishReason: first.finishReason,
    raw: first.raw,
  });

  let parsed = extractJson(first.raw);
  let salvaged = false;
  let retried = false;

  const truncated = looksTruncated(first.raw, first.finishReason);
  if (!parsed && (truncated || !first.raw)) {
    const salvage = salvageTruncatedJson(first.raw, kind);
    if (salvage?.parsed?.narration) {
      parsed = salvage.parsed;
      salvaged = true;
      attemptLog.push({
        label: "salvage",
        repairedRaw: salvage.repairedRaw,
        usedDefaults: salvage.usedDefaults,
      });
    }
  }

  // salvage でもキー不足で呼び出し側が困る場合があるが、narration があれば再試行しない
  // （物語の「最初からやり直し」を避ける）。完全失敗時のみ短い再生成。
  if (!parsed) {
    retried = true;
    const kept = peekNarration(first.raw);
    const bridge = kept ? `${kept}\n\n${RETRY_NOTE}` : RETRY_NOTE;
    onStream?.(first.raw, bridge);

    const retryUser =
      "前回の出力は途中切断か不正JSONでした。説明なしで有効なJSONのみ再出力。" +
      "narrationは日本語で2〜3文に短く。必須キーをすべて含め、必ず閉じ括弧まで書くこと。";

    const second = await runOnce(
      [
        ...messages,
        { role: "assistant", content: first.raw || "(empty)" },
        { role: "user", content: retryUser },
      ],
      0.25,
      Math.min(max_tokens, 700),
      (raw, peek) => {
        const shown = kept
          ? `${kept}\n\n${RETRY_NOTE}\n\n${peek || ""}`
          : `${RETRY_NOTE}\n\n${peek || ""}`;
        onStream?.(raw, shown.trim());
      }
    );
    attemptLog.push({
      label: "attempt2",
      finishReason: second.finishReason,
      raw: second.raw,
    });

    parsed = extractJson(second.raw);
    if (!parsed) {
      const salvage2 = salvageTruncatedJson(second.raw, kind);
      if (salvage2?.parsed) {
        parsed = salvage2.parsed;
        salvaged = true;
        attemptLog.push({
          label: "salvage2",
          repairedRaw: salvage2.repairedRaw,
          usedDefaults: salvage2.usedDefaults,
        });
      }
    }
  }

  const raw = attemptLog
    .map((a) => {
      if (a.label.startsWith("salvage")) {
        return `/* ${a.label} usedDefaults=${!!a.usedDefaults} */\n${
          a.repairedRaw || ""
        }`;
      }
      return `/* ${a.label} finish_reason=${a.finishReason || "?"} */\n${
        a.raw || ""
      }`;
    })
    .join("\n\n----\n\n");

  return { raw, parsed, salvaged, retried, attempts: attemptLog };
}

function continuityBlock(state) {
  return JSON.stringify(buildContinuity(state), null, 0);
}

export async function generateEncounter(state, { onStream } = {}) {
  if (stubMode) return stubEncounter(state, onStream);
  const boss = isBossBattle(state);
  const n = nextBattleNumber(state);
  const user = `一本道の短編。全${PACING.totalEncounters}戦中の第${n}戦を生成。
${boss ? "最終戦（クライマックス）。余韻は残しつつ冗長にしない。" : "通常戦。導入は簡潔に。"}
戦闘は短く：プレイヤー行動${PACING.maxActionsPerCombat}回以内で決着する想定。monster.hp は控えめに。
連続性: ${continuityBlock(state)}

JSONキー: narration（日本語2〜3文）, imagePrompt（${IMAGE_PROMPT_HINT}）, monster{name,hp,atk,desc}, choices（日本語の行動2〜4）
choicesは攻撃・交渉・観察・ガラクタ・逃走など多様に。必ずJSONを最後まで閉じる。`;

  return chatJson({
    user,
    schema: ENCOUNTER_SCHEMA,
    max_tokens: 1000,
    temperature: boss ? 0.75 : 0.9,
    onStream,
    kind: "encounter",
  });
}

export async function resolveAction(
  state,
  choiceText,
  { onStream, actionIndex = 1, maxActions = 3, forceFinale = false } = {}
) {
  if (stubMode) return stubResolve(state, choiceText, onStream, { forceFinale, actionIndex });
  const user = `行動の結果を物語として裁定（短い戦闘）。
連続性: ${continuityBlock(state)}
敵: ${JSON.stringify(state.encounter?.monster || null)}
行動: ${JSON.stringify(choiceText)}
手数: ${actionIndex}/${maxActions}${forceFinale ? "（最終手。必ず combatOver:true と勝利か逃走で決着）" : ""}

戦闘は最大${maxActions}手。monsterHp を十分減らし、早めに combatOver せよ。
narration は情景豊かだが2〜3文で短く。
effects 差分キー: hp,maxHp,atk,def,gold,exp,monsterHp,
newWeapon:{name,atk}|null, newArmor:{name,def}|null, junk:[...]
武器/防具は1スロット。新規入手時は旧装備を捨てる想定。discardLine に短い捨て台詞（任意）。
combatOver / victory / escaped。継続なら nextChoices。必ずJSONを閉じる。`;

  return chatJson({
    user,
    schema: RESOLVE_SCHEMA,
    max_tokens: 1100,
    temperature: 0.88,
    onStream,
    kind: "resolve",
  });
}

export async function generateRoadEvent(state, { onStream } = {}) {
  if (stubMode) return stubEvent(state, onStream);
  const user = `戦闘の合間の短い道中イベント（非戦闘）。
連続性: ${continuityBlock(state)}
霧、残骸、奇妙な商人、ガラクタの山など。narration は2〜3文。
effects は軽く（hp/gold/junk/装備は稀でよい）。discardLine 任意。JSONは必ず閉じる。`;

  return chatJson({
    user,
    schema: EVENT_SCHEMA,
    max_tokens: 900,
    temperature: 0.92,
    onStream,
    kind: "event",
  });
}

export async function generateEnding(state, kind, { onStream } = {}) {
  if (stubMode) return stubEnding(state, kind, onStream);
  const p = state.player;
  const user = `短編の${kind === "win" ? "勝利エンディング" : "力尽きエンディング"}を書いてください。
旅の振り返りを必須: 武器=${JSON.stringify(p.weapon)}, 防具=${JSON.stringify(p.armor)},
ガラクタ=${JSON.stringify(p.junk)}, HP=${p.hp}/${p.maxHp}, 金=${p.gold}, 戦数=${state.encounterIndex}/${PACING.totalEncounters}
近況: ${continuityBlock(state)}
JSON: title（短い題）, narration（3〜5文。余韻はあるが冗長にしない）, imagePrompt（${IMAGE_PROMPT_HINT}）。必ず閉じる。`;

  return chatJson({
    user,
    schema: ENDING_SCHEMA,
    max_tokens: 1200,
    temperature: 0.8,
    onStream,
    kind: "ending",
  });
}

/**
 * テスト用: 切断されたストリーム → salvage / 再試行UXをシミュレート
 * （実モデルなしで「最初からやり直し」防止を検証）
 */
export async function simulateTruncatedChat({
  truncatedRaw,
  kind = "encounter",
  retryRaw = null,
  finishReason = "length",
  onStream,
}) {
  const attemptLog = [];
  let acc = "";
  for (const ch of truncatedRaw) {
    acc += ch;
    onStream?.(acc, peekNarration(acc));
    await new Promise((r) => setTimeout(r, 0));
  }
  attemptLog.push({ label: "attempt1", finishReason, raw: truncatedRaw });

  let parsed = extractJson(truncatedRaw);
  let salvaged = false;
  let retried = false;

  if (!parsed && looksTruncated(truncatedRaw, finishReason)) {
    const salvage = salvageTruncatedJson(truncatedRaw, kind);
    if (salvage?.parsed?.narration) {
      parsed = salvage.parsed;
      salvaged = true;
      attemptLog.push({
        label: "salvage",
        repairedRaw: salvage.repairedRaw,
        usedDefaults: salvage.usedDefaults,
      });
    }
  }

  if (!parsed && retryRaw != null) {
    retried = true;
    const kept = peekNarration(truncatedRaw);
    const bridge = kept ? `${kept}\n\n${RETRY_NOTE}` : RETRY_NOTE;
    onStream?.(truncatedRaw, bridge);
    let acc2 = "";
    for (const ch of retryRaw) {
      acc2 += ch;
      const peek = peekNarration(acc2);
      const shown = kept
        ? `${kept}\n\n${RETRY_NOTE}\n\n${peek || ""}`
        : `${RETRY_NOTE}\n\n${peek || ""}`;
      onStream?.(acc2, shown.trim());
      await new Promise((r) => setTimeout(r, 0));
    }
    attemptLog.push({ label: "attempt2", finishReason: "stop", raw: retryRaw });
    parsed = extractJson(retryRaw) || salvageTruncatedJson(retryRaw, kind)?.parsed;
  }

  const raw = attemptLog
    .map((a) => {
      if (a.label.startsWith("salvage")) {
        return `/* ${a.label} usedDefaults=${!!a.usedDefaults} */\n${
          a.repairedRaw || ""
        }`;
      }
      return `/* ${a.label} finish_reason=${a.finishReason || "?"} */\n${
        a.raw || ""
      }`;
    })
    .join("\n\n----\n\n");

  return { raw, parsed, salvaged, retried, attempts: attemptLog, retryNote: RETRY_NOTE };
}

/* ========== stubs ========== */

async function fakeStream(text, onStream) {
  if (!onStream) return;
  let acc = "";
  for (const ch of text) {
    acc += ch;
    onStream(`{"narration":${JSON.stringify(acc)}`, acc);
    await new Promise((r) => setTimeout(r, 8));
  }
}

async function stubEncounter(state, onStream) {
  const boss = isBossBattle(state);
  const n = nextBattleNumber(state);
  const monsters = [
    { name: "霧の誤訳", hp: 22, atk: 7, desc: "言葉を取り違えるたびに形が歪む。" },
    { name: "値札の影", hp: 28, atk: 9, desc: "割引シールが貼られた人影。" },
    { name: "袋の中の天気", hp: 30, atk: 10, desc: "開けると小雨が降る袋。" },
    {
      name: "影の守護者・試作号",
      hp: 88,
      atk: 15,
      desc: "一本道の終点で、冠をかざす未完成の王。",
    },
  ];
  const m = boss ? monsters[3] : monsters[(n - 1) % 3];
  const narration = boss
    ? `道が細い線になって消えた。そこに立っていたのは『${m.name}』——旅のあいだ拾い集めたガラクタの匂いを、まるで名簿のように読み上げる影だった。空気が頁をめくる音に似ている。`
    : `第${n}の気配。道の向こうから『${m.name}』が歩み出た。${m.desc}旅人の${state.player.weapon.name}が、わずかに鳴った。`;
  await fakeStream(narration, onStream);
  const parsed = {
    narration,
    imagePrompt: boss
      ? "unfinished crowned shadow king at road's end, dark fantasy illustration"
      : `strange fantasy creature "${m.name}", foggy path encounter, dark fantasy illustration`,
    monster: { ...m, hp: Math.min(m.hp, boss ? 28 : 18) },
    choices: boss
      ? ["全力で斬る", "冠の由来を問う", "ガラクタを差し出す", "逃げる（末路）"]
      : ["斬りかかる", "話しかける", "ガラクタを振る", "道を譲れと求める"],
  };
  return { raw: JSON.stringify(parsed, null, 2), parsed };
}

async function stubResolve(state, choiceText, onStream, { forceFinale = false } = {}) {
  const t = String(choiceText);
  const mon = state.encounter?.monster;
  const n = state.encounterIndex;
  let parsed;

  if (/逃/.test(t)) {
    parsed = {
      narration:
        "後ろなどないのに、旅人は踵を返した。霧が笑い、靴音だけが物語から脱落する。傷は浅いが、自尊心は深い。",
      discardLine: "",
      effects: { hp: -4, junk: ["逃げ恥の小石"] },
      combatOver: true,
      escaped: true,
      victory: false,
    };
  } else if (/話|問|譲|差/.test(t)) {
    parsed = {
      narration: `${mon?.name || "影"}は一瞬、人間めいた表情を作った。交渉は成立したのか、単に飽きたのか——足元に冷たい光が残る。`,
      discardLine: "",
      effects: {
        exp: 10,
        gold: 6,
        monsterHp: -(mon?.hp || 20),
        junk: ["納得のレシート"],
      },
      combatOver: true,
      victory: true,
      escaped: false,
    };
    if (n === 0) {
      parsed.effects.newWeapon = { name: "匙の剣", atk: 5 };
      parsed.discardLine =
        "木の枝が急に他人の持ち物に見え、道端へ置いてきた。理由は説明できない。";
    }
    if (n === 1) {
      parsed.effects.newArmor = { name: "霧よけの新聞紙", def: 3 };
      parsed.discardLine = "ぼろ布を脱ぎ捨てた。新聞紙のほうがフォーマルに思えたのだ。";
    }
  } else {
    const dmg = Math.max(1, totalAtk(state.player) - 1);
    const hit = Math.max(1, (mon?.atk || 8) - totalDef(state.player));
    const left = (mon?.hp || 20) - dmg;
    parsed = {
      narration: `「${t}」——刃と影が触れ、火花ではなくインクが散った。物語が一行、乱暴に書き換えられる。`,
      discardLine: "",
      effects: {
        monsterHp: -dmg,
        hp: -hit,
        exp: left <= 0 ? 14 : 4,
        gold: left <= 0 ? 5 : 0,
        junk: left <= 0 ? ["敵の脚注"] : [],
      },
      combatOver: left <= 0,
      victory: left <= 0,
      escaped: false,
      nextChoices: left <= 0 ? [] : ["さらに斬る", "間合いを取る", "逃げる"],
    };
    if (left <= 0 && n === 2) {
      parsed.effects.newWeapon = { name: "錆びた終章", atk: 8 };
      parsed.discardLine = "前の武器を、章の区切りのように道に置いた。";
    }
  }
  if (forceFinale && !parsed.escaped) {
    parsed.combatOver = true;
    parsed.victory = true;
    parsed.effects.monsterHp = -(mon?.hp || 20);
    parsed.narration += " 影は短く散った。";
  }
  await fakeStream(parsed.narration, onStream);
  return { raw: JSON.stringify(parsed, null, 2), parsed };
}

async function stubEvent(state, onStream) {
  const narration =
    "戦闘のあいだ、道は小さな休息を差し出した。誰かの落ちた手帳、中身は白紙。旅人はそれをガラクタとして懐にしまい、白紙の匂いだけが残った。";
  await fakeStream(narration, onStream);
  const parsed = {
    narration,
    effects: { junk: ["白紙の手帳"], hp: 3 },
    discardLine: "",
  };
  return { raw: JSON.stringify(parsed, null, 2), parsed };
}

async function stubEnding(state, kind, onStream) {
  const p = state.player;
  const title = kind === "win" ? "霧が頁を閉じる" : "道の途中の欠落";
  const narration =
    kind === "win"
      ? `影の守護者は、旅人が集めた${p.junk.length}個のガラクタの名前を最後まで読み切れずに散った。片手には『${p.weapon.name}』、肩には『${p.armor.name}』。金は${p.gold}。勝ち負けより先に、物語の余白が残った。一本道はそこで終わり、読者だけが頁をめくれる。`
      : `旅人の足が止まった。HPは尽きたが、袋の中のガラクタ（${p.junk.join("、") || "空"}）はまだ音を立てている。『${p.weapon.name}』は倒れ方を知らず、霧だけが続きの文章を書きかけてやめた。`;
  await fakeStream(narration, onStream);
  const parsed = {
    title,
    narration,
    imagePrompt:
      kind === "win"
        ? "traveler at misty road ending, quiet morning, storybook"
        : "fallen traveler in fog, unfinished journey, storybook",
  };
  return { raw: JSON.stringify(parsed, null, 2), parsed };
}

export { MODELS };
