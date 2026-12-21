/**
 * 読書向けテキストUI — newQ
 */

import { GAME_TITLE, MODELS, PACING } from "./data.js";
import * as engine from "./engine.js";
import * as llm from "./llm.js";
import * as image from "./image.js";

const $ = (sel) => document.querySelector(sel);

let busy = false;
let showRaw = false;

function setBusy(v, msg) {
  busy = v;
  document.body.classList.toggle("is-busy", v);
  const ov = $("#busy-overlay");
  if (ov) {
    ov.classList.toggle("hidden", !v);
    $("#busy-msg").textContent = msg || "語り手が筆を走らせています…";
  }
}

function renderStats(state) {
  const p = state.player;
  const atk = engine.totalAtk(p);
  const def = engine.totalDef(p);
  const act = state.encounter
    ? `　手 ${state.encounter.actionsTaken || 0}/${PACING.maxActionsPerCombat}`
    : "";
  $("#stat-line").textContent =
    `HP ${p.hp}/${p.maxHp}　攻 ${atk}　防 ${def}　金 ${p.gold}　Lv ${p.level}　戦 ${state.encounterIndex}/${PACING.totalEncounters}${act}`;
  $("#equip-line").textContent =
    `武器: ${p.weapon.name}（攻+${p.weapon.atk}）　/　防具: ${p.armor.name}（防+${p.armor.def}）`;
  $("#junk-line").textContent =
    p.junk.length > 0
      ? `ガラクタ（${p.junk.length}）: ${p.junk.join("、")}`
      : "ガラクタ: （まだない）";
}

/** サイドに固定表示する「いまの挨絵」（ログには埋め込まない） */
function renderStageIllust(state) {
  const host = $("#stage-illust");
  if (!host) return;
  const images = (state.story || []).filter((e) => e.kind === "image");
  const current = images.length ? images[images.length - 1] : null;
  host.innerHTML = "";
  if (!current) {
    const ph = document.createElement("div");
    ph.className = "illust-placeholder idle";
    ph.textContent = engine.getImagesEnabled()
      ? "（まだ絵はありません）"
      : "（挨絵オフ）";
    host.appendChild(ph);
    return;
  }
  if (current.status === "ready" && current.src) {
    const fig = document.createElement("figure");
    const img = document.createElement("img");
    img.src = current.src;
    img.alt = current.alt || "挨絵";
    fig.appendChild(img);
    if (current.alt) {
      const cap = document.createElement("figcaption");
      cap.textContent = current.alt;
      fig.appendChild(cap);
    }
    host.appendChild(fig);
    return;
  }
  const ph = document.createElement("div");
  if (current.status === "pending") {
    ph.className = "illust-placeholder";
    ph.textContent = current.progress
      ? `挨絵を描いています… ${current.progress}`
      : "挨絵を描いています…";
  } else if (current.status === "error") {
    ph.className = "illust-placeholder error";
    ph.textContent = "挨絵を描けませんでした";
  } else {
    ph.className = "illust-placeholder idle";
    ph.textContent = "（セーブ時に挨絵は省略）";
  }
  host.appendChild(ph);
}

function renderStory(state) {
  const book = $("#story-book");
  book.innerHTML = "";
  for (const entry of state.story) {
    if (entry.kind === "image") continue; // サイド固定表示のみ
    if (entry.kind === "title") {
      const h = document.createElement("h3");
      h.textContent = entry.text;
      book.appendChild(h);
      continue;
    }

    const p = document.createElement("p");
    p.className = `story-line kind-${entry.kind}`;
    if (entry.kind === "action") {
      p.textContent = `＞ ${entry.text}`;
    } else if (entry.kind === "note") {
      p.textContent = `（${entry.text}）`;
    } else if (entry.kind === "discard") {
      p.textContent = `※ ${entry.text}`;
    } else {
      p.textContent = entry.text;
    }
    book.appendChild(p);
  }

  if (state.streamingText) {
    const live = document.createElement("p");
    live.className = "story-line kind-streaming";
    live.textContent = state.streamingText;
    book.appendChild(live);
  }

  book.scrollTop = book.scrollHeight;
  renderStageIllust(state);
}

function setGameMode(on) {
  document.body.classList.toggle("mode-game", !!on);
}

function isDrawing(state) {
  return (state.story || []).some(
    (e) => e.kind === "image" && e.status === "pending"
  );
}

function renderActions(state) {
  const box = $("#action-panel");
  const choices = $("#choices");
  const advanceWrap = $("#advance-wrap");
  const epilogue = $("#epilogue-panel");
  choices.innerHTML = "";
  advanceWrap.innerHTML = "";
  epilogue.classList.add("hidden");
  const drawing = isDrawing(state);
  // 挨絵待ちで道ボタンまで永久 disable しない（最終戦で詰まる原因だった）
  const locked = busy;

  if (state.phase === "epilogue") {
    box.classList.add("hidden");
    epilogue.classList.remove("hidden");
    $("#epilogue-msg").textContent =
      state.ending === "win"
        ? "物語は閉じました。下のログを読み返し、コピーや保存ができます。"
        : "旅は途切れました。それでもログには奇妙な文章が残っています。";
    return;
  }

  box.classList.remove("hidden");

  if (drawing) {
    const wait = document.createElement("p");
    wait.className = "hint";
    wait.textContent = "挨絵を描いています…（待てないときは下のボタンで進められます）";
    advanceWrap.appendChild(wait);
    const skip = document.createElement("button");
    skip.type = "button";
    skip.className = "btn";
    skip.textContent = "挨絵を打ち切って進む";
    skip.addEventListener("click", () => {
      engine.clearStuckIllustrations("プレイヤーが挨絵を打ち切りました");
      paint();
    });
    advanceWrap.appendChild(skip);
  }

  if (state.phase === "road" && !state.gameOver && !state.cleared) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-primary";
    const n = engine.nextBattleNumber(state);
    btn.textContent =
      n >= PACING.totalEncounters ? "最終の影へ進む" : `道を進む（第${n}戦へ）`;
    btn.disabled = locked;
    btn.addEventListener("click", async () => {
      if (busy) return;
      engine.clearStuckIllustrations();
      setBusy(true, "次の頁を書いています…");
      try {
        await engine.advance();
      } catch (e) {
        console.error(e);
        try {
          engine.clearStuckIllustrations();
        } catch {
          /* ignore */
        }
      } finally {
        setBusy(false);
        paint();
      }
    });
    advanceWrap.appendChild(btn);
  }

  if (state.phase === "encounter" && state.encounter) {
    const enc = state.encounter;
    const hand = `${enc.actionsTaken || 0}/${PACING.maxActionsPerCombat}`;
    $("#enc-meta").textContent = enc.isBoss
      ? `最終戦 — ${enc.monster.name}　HP ${enc.monster.hp} / 攻 ${enc.monster.atk}　（手 ${hand}）`
      : `第${enc.battleNo}戦 — ${enc.monster.name}　HP ${enc.monster.hp} / 攻 ${enc.monster.atk}　（手 ${hand}）`;
    $("#enc-meta").classList.remove("hidden");
    $("#enc-desc").textContent = enc.monster.desc;
    $("#enc-desc").classList.remove("hidden");

    for (const c of enc.choices) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn-choice";
      b.textContent = c;
      // 挨絵中も行動は可能（GPU完了待ちで最終戦が死ぬのを防ぐ）
      b.disabled = locked;
      b.addEventListener("click", () => onChoose(c));
      choices.appendChild(b);
    }
    $("#custom-row").classList.toggle("hidden", locked);
  } else {
    $("#enc-meta").classList.add("hidden");
    $("#enc-desc").classList.add("hidden");
    $("#custom-row").classList.add("hidden");
  }

  if (
    state.phase === "resolve_wait" ||
    state.phase === "event" ||
    state.phase === "ending"
  ) {
    $("#custom-row").classList.add("hidden");
  }
}

async function onChoose(text) {
  if (busy) return;
  engine.clearStuckIllustrations();
  setBusy(true, "結果を紡いでいます…");
  try {
    await engine.chooseAction(text);
  } catch (e) {
    console.error(e);
    try {
      engine.clearStuckIllustrations();
    } catch {
      /* ignore */
    }
  } finally {
    setBusy(false);
    paint();
  }
}

function renderRaw(state) {
  const pre = $("#raw-json");
  if (!showRaw) {
    pre.classList.add("hidden");
    return;
  }
  pre.classList.remove("hidden");
  pre.textContent = state.lastRawJson || "（まだJSONなし）";
}

function downloadHtml() {
  const html = engine.storyHtmlDocument();
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `newQ-story-${Date.now()}.html`;
  a.click();
  URL.revokeObjectURL(a.href);
}

export function paint() {
  const state = engine.getState();
  renderStats(state);
  renderStory(state);
  renderActions(state);
  renderRaw(state);
  const parts = [];
  if (llm.getLoadedModelId()) {
    parts.push(
      `${llm.getLoadedModelId()}${llm.isStubMode() ? "（スタブ）" : ""}`
    );
  } else {
    parts.push("モデル未ロード");
  }
  if (engine.getImagesEnabled()) {
    parts.push(
      image.isImageReady()
        ? "挨絵ON"
        : image.didImageLoadFail()
          ? "挨絵読込失敗"
          : "挨絵準備中"
    );
  }
  $("#model-badge").textContent = parts.join(" · ");
}

export function bindUi() {
  document.title = "newQ";
  $("#game-title").textContent = "newQ";
  $("#game-sub").textContent = GAME_TITLE;

  const modelSel = $("#model-select");
  for (const m of MODELS) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.label} — ${m.size}`;
    if (m.default) opt.selected = true;
    modelSel.appendChild(opt);
  }

  $("#chk-images")?.addEventListener("change", (ev) => {
    $("#image-progress-wrap")?.classList.toggle("hidden", !ev.target.checked);
  });

  $("#btn-load-model").addEventListener("click", async () => {
    const entry = MODELS.find((m) => m.id === modelSel.value) || MODELS[1];
    const wantImages = !!$("#chk-images")?.checked;
    const stub = !!$("#chk-stub")?.checked;
    setBusy(true, "モデルを用意しています…");
    const bar = $("#load-progress");
    const label = $("#load-progress-label");
    bar.value = 0;
    label.textContent =
      "文章モデルを準備中…（初回のみダウンロード、以降はキャッシュ）";
    try {
      llm.setStubMode(stub);
      image.setImageStubMode(stub && wantImages);
      engine.setImagesEnabled(false);

      const res = await llm.loadModel(entry, ({ progress, text }) => {
        bar.value = Math.round((progress || 0) * 100);
        label.textContent = text || label.textContent;
      });
      label.textContent = `文章モデル準備完了: ${res.modelId}`;
      bar.value = 100;

      if (wantImages) {
        $("#image-progress-wrap")?.classList.remove("hidden");
        const ibar = $("#image-progress");
        const ilabel = $("#image-progress-label");
        try {
          image.setImageStubMode(stub);
          await image.loadImageModel(({ progress, text }) => {
            if (ibar) ibar.value = Math.round((progress || 0) * 100);
            if (ilabel) ilabel.textContent = text || ilabel.textContent;
          });
          engine.setImagesEnabled(true);
          if (ilabel) ilabel.textContent = "挨絵モデル準備完了";
        } catch (ie) {
          engine.setImagesEnabled(false);
          if (ilabel) {
            ilabel.textContent = `挨絵は使えません（物語のみ続行）: ${ie.message || ie}`;
          }
        }
      } else {
        engine.setImagesEnabled(false);
      }

      $("#screen-boot").classList.add("hidden");
      $("#screen-game").classList.remove("hidden");
      setGameMode(true);
      if (!engine.load()) await engine.startAdventure();
      setBusy(false);
      paint();
    } catch (e) {
      label.textContent =
        e.code === "NO_WEBGPU"
          ? "WebGPU が使えません。最新の Chrome / Edge を推奨。または『スタブ』で物語の骨組みだけ確認できます。"
          : `読み込み失敗: ${e.message || e}`;
      setBusy(false);
      setGameMode(false);
    }
  });

  $("#btn-new-game").addEventListener("click", async () => {
    if (!confirm("最初から読み直しますか？（セーブも消えます）")) return;
    engine.clearSave();
    await engine.startAdventure();
    paint();
  });

  $("#btn-save").addEventListener("click", () => {
    engine.save();
    alert("セーブしました（挨絵の画像データは容量のため保存しません）。");
  });

  $("#chk-raw").addEventListener("change", (ev) => {
    showRaw = ev.target.checked;
    paint();
  });

  $("#btn-custom").addEventListener("click", () => {
    const v = $("#custom-action").value.trim();
    if (!v) return;
    $("#custom-action").value = "";
    onChoose(v);
  });

  $("#custom-action").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      $("#btn-custom").click();
    }
  });

  $("#btn-copy-story").addEventListener("click", async () => {
    const text = engine.storyPlainText();
    try {
      await navigator.clipboard.writeText(text);
      alert("物語ログをコピーしました。");
    } catch {
      prompt("コピーして保存してください:", text);
    }
  });

  $("#btn-download-story").addEventListener("click", () => {
    const text = engine.storyPlainText();
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `newQ-story-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $("#btn-download-html")?.addEventListener("click", downloadHtml);
  $("#btn-download-html-end")?.addEventListener("click", downloadHtml);

  $("#btn-copy-story-end")?.addEventListener("click", () =>
    $("#btn-copy-story").click()
  );
  $("#btn-download-story-end")?.addEventListener("click", () =>
    $("#btn-download-story").click()
  );
  $("#btn-restart-end")?.addEventListener("click", () =>
    $("#btn-new-game").click()
  );

  engine.subscribe(() => paint());
}

export async function showWebGpuWarning() {
  const r = await llm.checkWebGPU();
  const el = $("#webgpu-warning");
  if (!r.ok) {
    el.classList.remove("hidden");
    el.textContent =
      "WebGPU が利用できません。最新の Google Chrome または Microsoft Edge で開いてください。開発確認は『スタブ語り手』でも可能です。挨絵には shader-f16 も必要です。";
  }
}
