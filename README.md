# newQ

ブラウザのなかの小さな **Qwen2.5** が、奇妙な一本道の物語を書いていく短編RPGです。  
（タイトル **newQ** は Qwen を逆から読んだもの。）

- 公開 URL: https://okuyamashin.github.io/game004/
- サーバー不要 / API キー不要 / 静的サイト（GitHub Pages）
- 物語の裁定は Qwen、安全弁（数値クランプ・短い戦闘・勝敗・4戦構成）は JavaScript
- 任意で **SD-Turbo**（ONNX Runtime Web / WebGPU）による挨絵

## ご注意（免責）

このゲームの文章を書くAI「Qwen2.5」は中国の Alibaba Cloud が開発したモデルです。挨絵（任意）には Stability AI の SD-Turbo を使います。動作はすべてあなたのブラウザ内で完結し、入力や物語のデータが外部に送られることはありません（モデルとライブラリの取得時のみ Hugging Face / CDN に通信します）。それでも気になる方はご利用をお控えください。

コード上も解析タグや物語データの送信は入れていません。外部通信はモデル／ライブラリのダウンロードに限られます。

## 遊び方

1. 最新の **Chrome** または **Edge**（WebGPU 対応）で上記 URL を開く
2. 文章モデルを選び、必要なら「挨絵も描く」にチェックして「読みはじめる」
3. 「道を進む」→ Qwen が遭遇を書く（挨絵ONならその後に画像）
4. ボタンか自由入力で行動 → **各戦はおよそ2〜3手で決着**（JSが手数・ダメージを強制）
5. **全4戦**のあとエンディング。ログはコピー／テキスト／HTML（絵つき）保存可

セーブは `localStorage`（挨絵の画像バイトは容量のため保存しません）。

## 必要環境

| 項目 | 内容 |
|------|------|
| ブラウザ | WebGPU 対応の最新 Chrome / Edge 推奨 |
| 文章モデル | 0.5B 約1GB / 1.5B 約1.6GB（既定） / 3B 約2.5GB / 7B 約5GB |
| 挨絵（任意） | SD-Turbo fp16 約2.5GB（shader-f16 必須）。オフでも遊べます |

## 仕組み（要約）

- **一本道** / **全4戦** / 戦闘は最大3手で JS が決着を強制
- **Qwen**: 敵・選択肢・結果・道中・エンディング・英語 `imagePrompt`
- **SD-Turbo（任意）**: 遭遇・エンディングの挨絵。文章のあとに逐次生成
- **装備**: 武器1・防具1（入手で必ず置換）／ガラクタは無制限
- **読書UI**: ログ蓄積・ストリーム・挨絵インライン

ライブラリ: `@mlc-ai/web-llm@0.2.89`、`onnxruntime-web@1.27.0`、`@huggingface/transformers@4.3.2`、モデル `schmuell/sd-turbo-ort-web`

## ローカル確認

```bash
python3 -m http.server 8080
# http://localhost:8080/?stub=1
node tests/run-stub-tests.mjs
node tests/truncation-tests.mjs
node tests/combat-image-tests.mjs
```

## GitHub Pages

`.github/workflows/pages.yml` で `main` push 時にデプロイ。Source は **GitHub Actions**。

## ライセンスメモ

ゲーム本文コードはこのリポジトリの所有者に帰属。  
モデルウェイトと各ライブラリはそれぞれのライセンスに従ってください。
