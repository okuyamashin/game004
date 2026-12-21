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
narration は文学的で少し長めの日本語（2〜5文程度）。雰囲気・五感・奇妙さを大切に。
近況の物語と整合させ、所持装備やガラクタを自然に織り込んでよい。
キー名はスキーマ通り。数値は整数。英語・中国語の長文は避ける。`;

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

export function extractJson(text) {
  const cleaned = String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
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
    const open = String(partial || "").match(/"narration"\s*:\s*"((?:\\.|[^"\\])*)$/);
    if (!open) return "";
    try {
      return JSON.parse(`"${open[1]}`);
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

async function chatJson({
  user,
  schema,
  max_tokens = 420,
  temperature = 0.85,
  onStream,
}) {
  if (stubMode) throw new Error("STUB");
  if (!engine) throw new Error("モデル未ロード");

  const messages = [
    { role: "system", content: SYSTEM_JA },
    { role: "user", content: user },
  ];

  const runOnce = async (msgs, temp) => {
    let raw = "";
    const req = {
      messages: msgs,
      temperature: temp,
      max_tokens,
      stream: true,
      response_format: { type: "json_object", schema },
    };
    try {
      const chunks = await engine.chat.completions.create(req);
      for await (const chunk of chunks) {
        const delta = chunk?.choices?.[0]?.delta?.content || "";
        if (delta) {
          raw += delta;
          onStream?.(raw, peekNarration(raw));
        }
      }
    } catch {
      raw = "";
      const chunks = await engine.chat.completions.create({
        ...req,
        response_format: { type: "json_object" },
      });
      for await (const chunk of chunks) {
        const delta = chunk?.choices?.[0]?.delta?.content || "";
        if (delta) {
          raw += delta;
          onStream?.(raw, peekNarration(raw));
        }
      }
    }
    return raw;
  };

  let raw = await runOnce(messages, temperature);
  let parsed = extractJson(raw);
  if (!parsed) {
    raw = await runOnce(
      [
        ...messages,
        { role: "assistant", content: raw || "(empty)" },
        {
          role: "user",
          content: "不正です。説明なしで有効なJSONオブジェクトのみ再出力してください。",
        },
      ],
      0.3
    );
    parsed = extractJson(raw);
  }
  return { raw, parsed };
}

function continuityBlock(state) {
  return JSON.stringify(buildContinuity(state), null, 0);
}

export async function generateEncounter(state, { onStream } = {}) {
  if (stubMode) return stubEncounter(state, onStream);
  const boss = isBossBattle(state);
  const n = nextBattleNumber(state);
  const user = `一本道の短編。全${PACING.totalEncounters}戦中の第${n}戦を生成。
${boss ? "これが最終戦（クライマックス／ボス）。旅の集大成として濃く。" : "通常戦。短くても余韻のある導入を。"}
連続性: ${continuityBlock(state)}

JSONキー: narration（2〜5文の日本語）, monster{name,hp,atk,desc}, choices（日本語の行動2〜4）
choicesは攻撃・交渉・観察・ガラクタ・逃走など多様に。`;

  return chatJson({
    user,
    schema: ENCOUNTER_SCHEMA,
    max_tokens: 380,
    temperature: boss ? 0.75 : 0.9,
    onStream,
  });
}

export async function resolveAction(state, choiceText, { onStream } = {}) {
  if (stubMode) return stubResolve(state, choiceText, onStream);
  const user = `行動の結果を物語として裁定。
連続性: ${continuityBlock(state)}
敵: ${JSON.stringify(state.encounter?.monster || null)}
行動: ${JSON.stringify(choiceText)}

narration は結果を情景豊かに（2〜5文）。
effects 差分キー: hp,maxHp,atk,def,gold,exp,monsterHp,
newWeapon:{name,atk}|null, newArmor:{name,def}|null, junk:[...]
武器/防具は1スロット。新規入手時は旧装備を捨てる想定。discardLine に短い捨て台詞（任意）。
combatOver / victory / escaped。継続なら nextChoices。`;

  return chatJson({
    user,
    schema: RESOLVE_SCHEMA,
    max_tokens: 400,
    temperature: 0.88,
    onStream,
  });
}

export async function generateRoadEvent(state, { onStream } = {}) {
  if (stubMode) return stubEvent(state, onStream);
  const user = `戦闘の合間の短い道中イベント（非戦闘）。
連続性: ${continuityBlock(state)}
霧、残骸、奇妙な商人、ガラクタの山など。narration 2〜4文。
effects は軽く（hp/gold/junk/装備は稀でよい）。discardLine 任意。`;

  return chatJson({
    user,
    schema: EVENT_SCHEMA,
    max_tokens: 280,
    temperature: 0.92,
    onStream,
  });
}

export async function generateEnding(state, kind, { onStream } = {}) {
  if (stubMode) return stubEnding(state, kind, onStream);
  const p = state.player;
  const user = `短編の${kind === "win" ? "勝利エンディング" : "力尽きエンディング"}を書いてください。
旅の振り返りを必須: 武器=${JSON.stringify(p.weapon)}, 防具=${JSON.stringify(p.armor)},
ガラクタ=${JSON.stringify(p.junk)}, HP=${p.hp}/${p.maxHp}, 金=${p.gold}, 戦数=${state.encounterIndex}/${PACING.totalEncounters}
近況: ${continuityBlock(state)}
JSON: title（短い題）, narration（4〜8文。余韻のある日本語）`;

  return chatJson({
    user,
    schema: ENDING_SCHEMA,
    max_tokens: 480,
    temperature: 0.8,
    onStream,
  });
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
    monster: m,
    choices: boss
      ? ["全力で斬る", "冠の由来を問う", "ガラクタを差し出す", "逃げる（末路）"]
      : ["斬りかかる", "話しかける", "ガラクタを振る", "道を譲れと求める"],
  };
  return { raw: JSON.stringify(parsed, null, 2), parsed };
}

async function stubResolve(state, choiceText, onStream) {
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
  const parsed = { title, narration };
  return { raw: JSON.stringify(parsed, null, 2), parsed };
}

export { MODELS };
