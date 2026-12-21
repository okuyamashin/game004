# newQ

ブラウザのなかの小さな **Qwen2.5** が、奇妙な一本道の物語を書いていく短編RPGです。  
（タイトル **newQ** は Qwen を逆から読んだもの。）

- 公開予定 URL: https://okuyamashin.github.io/game004/
- サーバー不要 / API キー不要 / 静的サイト（GitHub Pages）
- 物語の裁定は Qwen、安全弁（数値クランプ・勝敗・4戦構成）は JavaScript

## 遊び方

1. 最新の **Chrome** または **Edge**（WebGPU 対応）で上記 URL を開く
2. モデルを選んで「読みはじめる」（初回だけダウンロード）
3. 「道を進む」→ Qwen が遭遇と選択肢を生成
4. ボタンか自由入力で行動 → 結果が物語とステータスに反映
5. **全4戦**（4戦目がクライマックス）のあと、旅を踏まえたエンディング
6. 途中・終了後いつでも物語ログを **コピー / テキスト保存** 可能

セーブはブラウザの `localStorage` に保存されます。

## 必要環境

| 項目 | 内容 |
|------|------|
| ブラウザ | WebGPU 対応の最新 Chrome / Edge 推奨 |
| 回線 | 初回のみモデルダウンロード（以降キャッシュ） |
| モデル目安 | 0.5B 約1GB / 1.5B 約1.6GB（既定） / 3B 約2.5GB / 7B 約5GB |

WebGPU が無い場合はタイトル画面の「スタブ語り手」で骨組みだけ確認できます（本番の面白さは実モデル向け）。

## 仕組み（要約）

- **一本道**: 戻らない。進む＝次の出来事
- **Qwen が担当**: 敵・選択肢・行動結果・（任意の）道中文・エンディング文
- **JS が担当**: 状態保存、JSON 検証、効果のクランプ、装備スロット規則、HP0/クリア判定、4戦ペース
- **装備**: 武器1・防具1。新しいのを得たら古いのは必ず捨てる（捨て台詞つき）
- **ガラクタ**: 上限なしで溜まる。物語の種としてプロンプトに渡す
- **読書UI**: 明朝系のログ、生成中ナレーションのストリーミング表示

使用ライブラリ: [`@mlc-ai/web-llm@0.2.89`](https://esm.run/@mlc-ai/web-llm@0.2.89)（ESM CDN）

## ローカル確認

```bash
# 例: 任意の静的サーバ
python3 -m http.server 8080
# http://localhost:8080/?stub=1
```

ロジックの自動テスト（スタブ）:

```bash
node tests/run-stub-tests.mjs
```

## GitHub Pages の設定（オーナー作業）

リポジトリに Pages 用ワークフロー（`.github/workflows/pages.yml`）を入れています。  
**初回だけ** リポジトリ設定が必要なことがあります。

1. GitHub → **Settings** → **Pages**
2. **Build and deployment** → **Source** を **GitHub Actions** にする  
   （「Deploy from a branch」のままでは Actions デプロイが有効にならないことがあります）
3. `main` への push 後、Actions の **Deploy to GitHub Pages** が成功するか確認
4. サイト: https://okuyamashin.github.io/game004/

エージェント側では Pages の Source 設定を変更できないため、上記はオーナーの操作が必要です。

## ライセンスメモ

ゲーム本文コードはこのリポジトリの所有者に帰属。  
モデルウェイトと WebLLM は各プロジェクトのライセンスに従ってください。
