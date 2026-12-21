/**
 * SD-Turbo on ONNX Runtime Web (WebGPU)
 * Pipeline adapted from the owner's working demo (schmuell/sd-turbo-ort-web).
 * Optional: game runs fully without this module succeeding.
 */

const ORT_VERSION = "1.27.0";
const ORT_SCRIPT = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort.webgpu.min.js`;
const TRANSFORMERS_URL =
  "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";
const MODEL_BASE =
  "https://huggingface.co/schmuell/sd-turbo-ort-web/resolve/main";
const TOKENIZER_ID = "Xenova/clip-vit-base-patch16";
const CACHE_NAME = "sd-turbo-ort-web-v1";

const MODEL_FILES = [
  {
    name: "text_encoder",
    label: "テキストエンコーダ",
    url: "text_encoder/model.onnx",
    size: 681393168,
    dims: { batch_size: 1 },
  },
  {
    name: "unet",
    label: "UNet",
    url: "unet/model.onnx",
    size: 1733430199,
    dims: {
      batch_size: 1,
      num_channels: 4,
      height: 64,
      width: 64,
      sequence_length: 77,
    },
  },
  {
    name: "vae_decoder",
    label: "VAEデコーダ",
    url: "vae_decoder/model.onnx",
    size: 99094314,
    dims: {
      batch_size: 1,
      num_channels_latent: 4,
      height_latent: 64,
      width_latent: 64,
    },
  },
];

const TOTAL_BYTES = MODEL_FILES.reduce((a, m) => a + m.size, 0);
const SIGMA = 14.6146;
const VAE_SCALING = 0.18215;

/** Fixed English style suffix for all prompts */
export const STYLE_SUFFIX =
  ", dark fantasy storybook illustration, muted earth tones, eerie atmosphere, ink and wash, highly detailed";

let stubMode = false;
let ready = false;
let loadFailed = false;
let sessions = {};
let tokenizer = null;
let ortRef = null;

export function setImageStubMode(on) {
  stubMode = !!on;
  if (stubMode) {
    ready = true;
    loadFailed = false;
  }
}

export function isImageReady() {
  return ready && !loadFailed;
}

export function didImageLoadFail() {
  return loadFailed;
}

export function buildImagePrompt(imagePrompt, monsterName) {
  const base = String(imagePrompt || "")
    .trim()
    .replace(/[\r\n]+/g, " ");
  if (base) {
    const withStyle = /illustration|detailed|fantasy/i.test(base)
      ? base
      : `${base}${STYLE_SUFFIX}`;
    return withStyle.slice(0, 220);
  }
  const name = String(monsterName || "strange shadow").slice(0, 40);
  return `a mysterious fantasy monster called "${name}", lone figure on a foggy road${STYLE_SUFFIX}`.slice(
    0,
    220
  );
}

async function ensureOrt() {
  if (globalThis.ort) {
    ortRef = globalThis.ort;
    return ortRef;
  }
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = ORT_SCRIPT;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("onnxruntime-web の読込に失敗しました"));
    document.head.appendChild(s);
  });
  ortRef = globalThis.ort;
  if (!ortRef) throw new Error("ort がありません");
  ortRef.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
  ortRef.env.wasm.numThreads = 1;
  return ortRef;
}

async function checkImageWebGPU() {
  if (!("gpu" in navigator)) {
    return "WebGPU 非対応のため挨絵モデルは使えません。";
  }
  let adapter = null;
  try {
    adapter = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
  } catch {
    /* ignore */
  }
  if (!adapter) return "WebGPU アダプタを取得できませんでした。";
  if (!adapter.features.has("shader-f16")) {
    return "この GPU は shader-f16 非対応のため SD-Turbo 挨絵は動きません。";
  }
  return null;
}

async function fetchWithProgress(url, onBytes) {
  let cache = null;
  try {
    cache = await caches.open(CACHE_NAME);
  } catch {
    /* ignore */
  }
  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      const buf = new Uint8Array(await hit.arrayBuffer());
      onBytes(buf.byteLength, buf.byteLength, true);
      return { buf, cached: true };
    }
  }
  const res = await fetch(url, { mode: "cors" });
  if (!res.ok) throw new Error(`ダウンロード失敗 (${res.status}): ${url}`);
  const total = Number(res.headers.get("content-length")) || 0;
  let buf;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    buf = total ? new Uint8Array(total) : null;
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (buf && loaded + value.length <= buf.length) buf.set(value, loaded);
      else chunks.push(value);
      loaded += value.length;
      onBytes(loaded, total || loaded, false);
    }
    if (!buf || chunks.length || loaded !== buf.length) {
      const merged = new Uint8Array(loaded);
      let off = 0;
      if (buf) {
        const n = Math.min(buf.length, loaded);
        merged.set(buf.subarray(0, n));
        off = n;
      }
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
      buf = merged;
    }
  } else {
    buf = new Uint8Array(await res.arrayBuffer());
    onBytes(buf.byteLength, buf.byteLength, false);
  }
  if (cache) {
    try {
      await cache.put(
        url,
        new Response(buf, {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(buf.byteLength),
          },
        })
      );
    } catch {
      /* quota */
    }
  }
  return { buf, cached: false };
}

/**
 * @param {(p: { progress: number, text: string }) => void} onProgress
 */
export async function loadImageModel(onProgress) {
  loadFailed = false;
  if (stubMode) {
    ready = true;
    onProgress?.({ progress: 1, text: "スタブ挨絵ジェネレータ準備完了" });
    return { stub: true };
  }

  const gpuMsg = await checkImageWebGPU();
  if (gpuMsg) {
    loadFailed = true;
    ready = false;
    throw new Error(gpuMsg);
  }

  try {
    if (navigator.storage?.persist) {
      try {
        await navigator.storage.persist();
      } catch {
        /* ignore */
      }
    }

    onProgress?.({ progress: 0.02, text: "ONNX Runtime を準備中…" });
    const ort = await ensureOrt();

    onProgress?.({ progress: 0.05, text: "CLIP トークナイザを準備中…" });
    const { AutoTokenizer, env: tfEnv } = await import(TRANSFORMERS_URL);
    tfEnv.allowLocalModels = false;
    tokenizer = await AutoTokenizer.from_pretrained(TOKENIZER_ID);

    let doneBytes = 0;
    sessions = {};
    for (let i = 0; i < MODEL_FILES.length; i++) {
      const m = MODEL_FILES[i];
      const { buf } = await fetchWithProgress(
        `${MODEL_BASE}/${m.url}`,
        (loaded, total, fromCache) => {
          const shown = doneBytes + Math.min(loaded, m.size);
          const pct = shown / TOTAL_BYTES;
          onProgress?.({
            progress: 0.08 + pct * 0.9,
            text: `${fromCache ? "キャッシュ" : "DL"} ${i + 1}/${MODEL_FILES.length} ${m.label}: ${(loaded / 1e6).toFixed(0)}MB`,
          });
        }
      );
      doneBytes += m.size;
      onProgress?.({
        progress: 0.08 + doneBytes / TOTAL_BYTES * 0.9,
        text: `${m.label} を GPU 用に準備中…`,
      });
      sessions[m.name] = await ort.InferenceSession.create(buf, {
        executionProviders: ["webgpu"],
        enableMemPattern: false,
        enableCpuMemArena: false,
        freeDimensionOverrides: m.dims,
        extra: {
          session: {
            disable_prepacking: "1",
            use_device_allocator_for_initializers: "1",
            use_ort_model_bytes_directly: "1",
            use_ort_model_bytes_for_initializers: "1",
          },
        },
      });
    }

    ready = true;
    loadFailed = false;
    onProgress?.({ progress: 1, text: "挨絵モデル準備完了（約2.5GB・キャッシュ可）" });
    return { stub: false };
  } catch (e) {
    ready = false;
    loadFailed = true;
    sessions = {};
    tokenizer = null;
    throw e;
  }
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randnLatents(n, sigma, seed) {
  const rnd = mulberry32(seed >>> 0);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let u = rnd();
    if (u === 0) u = 1e-12;
    const v = rnd();
    out[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) * sigma;
  }
  return out;
}

function inputType(sess, name) {
  const md = sess.inputMetadata;
  if (Array.isArray(md)) {
    const m = md.find((x) => x.name === name);
    if (m) return m.type || m.dataType;
  }
  return undefined;
}

function floatTensor(ort, sess, name, data, dims) {
  if (inputType(sess, name) === "float16") {
    if (typeof ort.Tensor.fromFloat32 === "function") {
      return ort.Tensor.fromFloat32(data, dims);
    }
    return new ort.Tensor("float16", data, dims);
  }
  return new ort.Tensor("float32", data, dims);
}

function toF32(t) {
  if (t.type === "float32") return t.data;
  if (typeof t.toFloat32 === "function") return t.toFloat32();
  return Float32Array.from(t.data, Number);
}

function pixelsToJpegDataUrl(pix, W, H, { maxSide = 384, quality = 0.72 } = {}) {
  const src = document.createElement("canvas");
  src.width = W;
  src.height = H;
  const ctx = src.getContext("2d");
  const im = ctx.createImageData(W, H);
  const plane = W * H;
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      let x = pix[c * plane + i] / 2 + 0.5;
      x = x < 0 ? 0 : x > 1 ? 1 : x;
      im.data[i * 4 + c] = Math.round(x * 255);
    }
    im.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(im, 0, 0);

  const scale = Math.min(1, maxSide / W);
  const dw = Math.round(W * scale);
  const dh = Math.round(H * scale);
  const out = document.createElement("canvas");
  out.width = dw;
  out.height = dh;
  out.getContext("2d").drawImage(src, 0, 0, dw, dh);
  return out.toDataURL("image/jpeg", quality);
}

/** 1x1 JPEG（Node テスト／canvas 不可時） */
const TINY_JPEG =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGfAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//Z";

async function stubGenerate(prompt, label) {
  if (typeof document === "undefined" || !document.createElement) {
    return TINY_JPEG;
  }
  try {
    const cv = document.createElement("canvas");
    if (!cv.getContext) return TINY_JPEG;
    cv.width = 384;
    cv.height = 384;
    const ctx = cv.getContext("2d");
    if (!ctx) return TINY_JPEG;
    const g = ctx.createLinearGradient(0, 0, 384, 384);
    g.addColorStop(0, "#2a3328");
    g.addColorStop(1, "#8b3a2a");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 384, 384);
    ctx.fillStyle = "#f3efe6";
    ctx.font = "16px serif";
    ctx.fillText("newQ stub illustration", 24, 48);
    ctx.font = "14px sans-serif";
    const lines =
      String(label || prompt || "monster")
        .slice(0, 80)
        .match(/.{1,28}/g) || [];
    lines.forEach((ln, i) => ctx.fillText(ln, 24, 90 + i * 22));
    return cv.toDataURL("image/jpeg", 0.75);
  } catch {
    return TINY_JPEG;
  }
}

/**
 * Generate one 512→JPEG image. Call only after Qwen text finishes (GPU contention).
 * @returns {Promise<{ dataUrl: string, prompt: string, seed: number }>}
 */
export async function generateIllustration(prompt, { seed, label, onProgress } = {}) {
  const finalPrompt = String(prompt || "").trim() || buildImagePrompt("", label || "shadow");
  if (stubMode || !ready) {
    if (!stubMode && !ready) throw new Error("挨絵モデル未準備");
    onProgress?.("スタブで描いています…");
    const dataUrl = await stubGenerate(finalPrompt, label);
    return { dataUrl, prompt: finalPrompt, seed: seed ?? 0 };
  }

  const ort = ortRef || globalThis.ort;
  if (!ort || !tokenizer || !sessions.unet) {
    throw new Error("挨絵セッションがありません");
  }

  onProgress?.("トークン化…");
  const usedSeed =
    seed != null
      ? seed >>> 0
      : crypto.getRandomValues(new Uint32Array(1))[0];

  let ids = Array.from(tokenizer.encode(finalPrompt), Number);
  if (ids.length > 77) ids = [...ids.slice(0, 76), ids[ids.length - 1]];
  while (ids.length < 77) ids.push(0);

  const te = sessions.text_encoder;
  const teIn = te.inputNames[0];
  const idTensor =
    inputType(te, teIn) === "int64"
      ? new ort.Tensor(
          "int64",
          BigInt64Array.from(ids, (v) => BigInt(v)),
          [1, 77]
        )
      : new ort.Tensor("int32", Int32Array.from(ids), [1, 77]);

  onProgress?.("テキストエンコード…");
  const teOut = await te.run({ [teIn]: idTensor });
  const hiddenT = teOut.last_hidden_state || teOut[te.outputNames[0]];
  const hidden = Float32Array.from(toF32(hiddenT));
  const hiddenDims = hiddenT.dims;

  const shape = [1, 4, 64, 64];
  const latent = randnLatents(4 * 64 * 64, SIGMA, usedSeed);
  const div = Math.sqrt(SIGMA * SIGMA + 1);
  const input = new Float32Array(latent.length);
  for (let i = 0; i < latent.length; i++) input[i] = latent[i] / div;

  onProgress?.("UNet（1ステップ）…");
  const un = sessions.unet;
  const tsTensor =
    inputType(un, "timestep") === "int32"
      ? new ort.Tensor("int32", Int32Array.from([999]), [1])
      : new ort.Tensor("int64", BigInt64Array.from([999n]), [1]);
  const unOut = await un.run({
    sample: floatTensor(ort, un, "sample", input, shape),
    timestep: tsTensor,
    encoder_hidden_states: floatTensor(
      ort,
      un,
      "encoder_hidden_states",
      hidden,
      hiddenDims
    ),
  });
  const epsT = unOut.out_sample || unOut[un.outputNames[0]];
  const eps = toF32(epsT);

  const z0 = new Float32Array(latent.length);
  for (let i = 0; i < latent.length; i++) {
    z0[i] = (latent[i] - SIGMA * eps[i]) / VAE_SCALING;
  }

  onProgress?.("VAE デコード…");
  const vd = sessions.vae_decoder;
  const vdIn = vd.inputNames[0];
  const vdOut = await vd.run({
    [vdIn]: floatTensor(ort, vd, vdIn, z0, shape),
  });
  const imgT = vdOut.sample || vdOut[vd.outputNames[0]];
  const pix = toF32(imgT);

  const dataUrl = pixelsToJpegDataUrl(pix, 512, 512);
  hiddenT.dispose?.();
  epsT.dispose?.();
  imgT.dispose?.();

  onProgress?.("完成");
  return { dataUrl, prompt: finalPrompt, seed: usedSeed };
}

export const IMAGE_MODEL_NOTE =
  "SD-Turbo（Stability AI）約2.5GB・初回のみダウンロード／以降キャッシュ";
