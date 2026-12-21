/** 「Qwenが紡ぐ奇妙な物語を読む」短編RPGの定数 */

export const GAME_TITLE = "影のほこらの伝説";
export const SAVE_KEY = "kage-hokora-story-rpg-v6";

/** web-llm 0.2.89 prebuiltAppConfig — Qwen2.5 Instruct */
export const MODELS = [
  {
    id: "Qwen2.5-0.5B-Instruct-q4f16_1-MLC",
    fallbackId: "Qwen2.5-0.5B-Instruct-q4f32_1-MLC",
    label: "Qwen2.5 0.5B Instruct",
    size: "約1GB",
  },
  {
    id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    fallbackId: "Qwen2.5-1.5B-Instruct-q4f32_1-MLC",
    label: "Qwen2.5 1.5B Instruct（推奨）",
    size: "約1.6GB",
    default: true,
  },
  {
    id: "Qwen2.5-3B-Instruct-q4f16_1-MLC",
    fallbackId: "Qwen2.5-3B-Instruct-q4f32_1-MLC",
    label: "Qwen2.5 3B Instruct",
    size: "約2.5GB",
  },
  {
    id: "Qwen2.5-7B-Instruct-q4f16_1-MLC",
    fallbackId: "Qwen2.5-7B-Instruct-q4f32_1-MLC",
    label: "Qwen2.5 7B Instruct",
    size: "約5GB",
  },
];

/** 全4戦。4戦目がクライマックス（ボス）。戦闘は短く（2〜3手）。 */
export const PACING = {
  totalEncounters: 4,
  recentStoryLines: 10,
  junkInPrompt: 12,
  /** プレイヤー行動の上限（この手数で強制終了） */
  maxActionsPerCombat: 3,
  /** 通常敵 HP 上限 ≈ playerAtk * この倍率 */
  monsterHpAtkFactor: 2.2,
  /** ボス HP 上限倍率 */
  bossHpAtkFactor: 2.8,
  /** 1行動あたり最低でも敵HPをこれだけ削る（攻撃相当） */
  minMonsterHpLossFactor: 0.55,
};

export const CLAMPS = {
  hpDelta: [-35, 45],
  maxHpDelta: [-4, 18],
  atkDelta: [-3, 3],
  defDelta: [-2, 3],
  goldDelta: [-40, 100],
  expDelta: [0, 80],
  monsterHpDelta: [-120, 25],
  monsterHp: [1, 220],
  monsterAtk: [1, 40],
  playerHp: [0, 140],
  playerMaxHp: [15, 140],
  baseAtk: [1, 28],
  baseDef: [0, 18],
  weaponAtk: [0, 32],
  armorDef: [0, 22],
  playerGold: [0, 9999],
  maxChoices: 4,
  maxChoiceLen: 36,
  maxNarrationLen: 560,
  maxEndingLen: 900,
  maxNameLen: 28,
  maxDescLen: 140,
  maxJunkNameLen: 28,
  maxDiscardLen: 180,
};

export function createInitialState() {
  return {
    version: 6,
    player: {
      name: "旅人",
      hp: 42,
      maxHp: 42,
      baseAtk: 5,
      baseDef: 1,
      gold: 8,
      exp: 0,
      level: 1,
      weapon: { name: "木の枝", atk: 3 },
      armor: { name: "ぼろ布", def: 1 },
      junk: [],
    },
    encounterIndex: 0, // クリア済み戦闘数 0..4
    gameOver: false,
    cleared: false,
    ending: null, // win | lose
    phase: "road", // road | event | encounter | resolve_wait | ending | epilogue
    encounter: null,
    pendingEvent: null,
    lastRawJson: "",
    streamingText: "",
    story: [
      {
        kind: "title",
        text: "影のほこらの伝説",
        at: Date.now(),
      },
      {
        kind: "narration",
        text: "一本の道だけが残っていた。地図も村もなく、振り返れば白い霧しかない。旅人は、まだ名前のない影のにおいを頼りに、ただ前へ歩いた。この道の終わりには、小さなモデルがでっち上げる奇妙な物語が待っている。",
        at: Date.now(),
      },
    ],
  };
}

export function totalAtk(player) {
  return (player.baseAtk || 0) + (player.weapon?.atk || 0);
}

export function totalDef(player) {
  return (player.baseDef || 0) + (player.armor?.def || 0);
}

export function nextBattleNumber(state) {
  return state.encounterIndex + 1;
}

export function isBossBattle(state) {
  return nextBattleNumber(state) >= PACING.totalEncounters;
}

export function buildContinuity(state) {
  const p = state.player;
  const recent = state.story
    .filter((e) => e.kind === "narration" || e.kind === "action" || e.kind === "event")
    .slice(-PACING.recentStoryLines)
    .map((e) => {
      if (e.kind === "action") return `【行動】${e.text}`;
      if (e.kind === "event") return `【道中】${e.text}`;
      return e.text;
    })
    .join("\n");

  return {
    battle: `${nextBattleNumber(state)}/${PACING.totalEncounters}`,
    isFinalBattle: isBossBattle(state),
    hp: `${p.hp}/${p.maxHp}`,
    attack: totalAtk(p),
    defense: totalDef(p),
    weapon: p.weapon,
    armor: p.armor,
    gold: p.gold,
    level: p.level,
    junk: p.junk.slice(-PACING.junkInPrompt),
    recentStory: recent,
  };
}

export const ENCOUNTER_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    narration: { type: "string" },
    imagePrompt: { type: "string" },
    monster: {
      type: "object",
      properties: {
        name: { type: "string" },
        hp: { type: "integer" },
        atk: { type: "integer" },
        desc: { type: "string" },
      },
      required: ["name", "hp", "atk", "desc"],
    },
    choices: {
      type: "array",
      items: { type: "string" },
      minItems: 2,
      maxItems: 4,
    },
  },
  required: ["narration", "monster", "choices"],
});

export const RESOLVE_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    narration: { type: "string" },
    discardLine: { type: "string" },
    effects: {
      type: "object",
      properties: {
        hp: { type: "integer" },
        maxHp: { type: "integer" },
        atk: { type: "integer" },
        def: { type: "integer" },
        gold: { type: "integer" },
        exp: { type: "integer" },
        monsterHp: { type: "integer" },
        newWeapon: {
          type: ["object", "null"],
          properties: { name: { type: "string" }, atk: { type: "integer" } },
        },
        newArmor: {
          type: ["object", "null"],
          properties: { name: { type: "string" }, def: { type: "integer" } },
        },
        junk: { type: "array", items: { type: "string" } },
      },
    },
    combatOver: { type: "boolean" },
    victory: { type: "boolean" },
    escaped: { type: "boolean" },
    nextChoices: { type: "array", items: { type: "string" }, maxItems: 4 },
  },
  required: ["narration", "effects", "combatOver"],
});

export const EVENT_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    narration: { type: "string" },
    effects: {
      type: "object",
      properties: {
        hp: { type: "integer" },
        gold: { type: "integer" },
        junk: { type: "array", items: { type: "string" } },
        newWeapon: {
          type: ["object", "null"],
          properties: { name: { type: "string" }, atk: { type: "integer" } },
        },
        newArmor: {
          type: ["object", "null"],
          properties: { name: { type: "string" }, def: { type: "integer" } },
        },
      },
    },
    discardLine: { type: "string" },
  },
  required: ["narration"],
});

export const ENDING_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    title: { type: "string" },
    narration: { type: "string" },
    imagePrompt: { type: "string" },
  },
  required: ["narration"],
});

/** 英語 imagePrompt 用の短いスタイル接尾（image.js と同じ系統） */
export const IMAGE_PROMPT_HINT =
  "short English visual description of the monster/scene only (no Japanese), e.g. 'foggy road, price-tag shadow creature'";
