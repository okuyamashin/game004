/**
 * note.com 向け HTML 書き出し（コピーボタン埋め込み）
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

const llm = await import(pathToFileURL(path.join(root, "js/llm.js")).href);
const image = await import(pathToFileURL(path.join(root, "js/image.js")).href);
const engine = await import(pathToFileURL(path.join(root, "js/engine.js")).href);

llm.setStubMode(true);
image.setImageStubMode(true);
engine.setImagesEnabled(true);
await image.loadImageModel(() => {});
await engine.startAdventure();
await engine.advance();
for (let i = 0; i < 50; i++) {
  if (
    (engine.getState().story || []).some(
      (e) => e.kind === "image" && e.status === "ready"
    )
  ) {
    break;
  }
  await new Promise((r) => setTimeout(r, 20));
}

const html = engine.storyHtmlDocument();
assert.ok(html.includes("btn-copy-all"), "whole-story copy button");
assert.ok(html.includes("btn-copy-text"), "per-section text copy");
assert.ok(html.includes("btn-copy-image"), "image copy button");
assert.ok(html.includes("ClipboardItem"), "clipboard PNG path");
assert.ok(html.includes("image/png"), "png mime");
assert.ok(html.includes("@media print"), "print hide");
assert.ok(html.includes(".no-print"), "no-print class");
assert.ok(html.includes("dl-fallback"), "download fallback");
assert.ok(html.includes("data:image/"), "embedded image data URL");
assert.ok(html.includes("文章をコピー"));
assert.ok(html.includes("画像をコピー"));
assert.ok(html.includes("全文をコピー"));
// script must not break HTML parser when saved
assert.ok(html.includes("</script>") || html.includes("<\\/script>"));

const plain = engine.storyPlainText();
assert.ok(plain.length > 20);

console.log("OK — HTML export clipboard helpers present");
console.log("  html bytes:", html.length, "images ready:", (engine.getState().story || []).filter((e) => e.kind === "image" && e.status === "ready").length);
