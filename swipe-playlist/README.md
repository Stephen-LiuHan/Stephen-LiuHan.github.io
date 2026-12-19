# Swipe Playlist

曲カードを左右にスワイプして音楽の好みを探り、シーン別のプレイリストを Spotify に作る個人用 Web アプリです。
ビルド不要の静的ファイルだけで動きます（バックエンドなし。Gemini キーを隠したい場合のみ任意のプロキシ）。

## アーキテクチャ

```
┌──────────────── ブラウザ（静的ファイル）────────────────┐
│ index.html / style.css                                     │
│ js/app.js     画面制御（スワイプ → 結果 → 作成・再生）     │
│ js/swipe.js   ドラッグ / スワイプ判定                      │
│ js/engine.js  候補プール・出題・スコア・テーマ分類         │
│ js/themes.js  フェーズ / 質問 / テーマ定義                 │
│ js/auth.js    OAuth 2.0 PKCE（トークンは localStorage）    │
│ js/spotify.js Web API クライアント                         │
│ js/llm.js     Gemini（JSON Schema 構造化出力）             │
└──────┬───────────────────────────┬───────────────────────┘
       │                           │（直接 or worker/ 経由）
 accounts.spotify.com          generativelanguage.googleapis.com
 api.spotify.com
```

### 処理の流れ
1. **候補プール**: `/me/top/tracks`（短期・中期・長期）と `/me/tracks` から最大約200曲を集める。
2. **出題（5枚ずつ先読み）**: 進行度で切り口を変える。
   - 序盤 `basic`（〜27%）: 「どっちが好き？」「この曲、好き？」
   - 中盤 `axis`（〜47%）: 「テンションが上がるのは？」など雰囲気の比較
   - 終盤 `scene`: 「カラオケで歌いたいのは？」「車で運転している時に聞きたいのは？」
   - Gemini があれば履歴を見て質問・候補曲・探索用の新曲（曲名+アーティスト → `/search` で実在確認）を決める。無ければ / 失敗したら `themes.js` のルールで出題。
   - 探索カード（5枚目以降、4枚に1枚）: ライブラリにない曲を「こういう曲好き？」と聞く。ジャンル検索（またはGeminiの提案）で選び、好評のジャンルは深掘り、不評は減らす。気に入った曲のアーティストも掘り下げる。
   - 同じ曲は1セッション2回まで・連続では出さない。前回までのセッションで出した曲は後回し。
3. **スコア**: 曲ごとに `like`、テーマ別スコア、雰囲気軸スコアを加減点。
4. **分類**: Gemini が曲をテーマ別に振り分け、名前・説明を付け、数曲を追加提案。無ければスコアで機械的に分類。探索で気に入った曲は「新しく見つけた曲」にまとめる。
5. **作成・再生**: `POST /me/playlists` → `POST /playlists/{id}/items`。再生は `PUT /me/player/play`（アクティブなデバイスが必要）か、Spotify アプリで開く。

### Spotify API の制約に合わせた設計
- 新規アプリは **Personal tier**（旧 Development Mode）。アプリ所有者は **Spotify Premium 必須**、認可ユーザーは最大5人。
- `recommendations` / `audio-features` / 曲の `popularity` は使えないため、「似た曲探し」は LLM の提案 + `/search` で代替しています。
- `/search` の `limit` 上限は 10。
- プレイリストは `POST /me/playlists` と `/playlists/{id}/items` を使う（旧 `/users/{id}/playlists`・`/playlists/{id}/tracks` は廃止）。

## セットアップ

### 1. Spotify Developer Dashboard
1. https://developer.spotify.com/dashboard に Premium アカウントでログイン。
2. **Create app**
   - App name / description: 任意
   - **Redirect URI**: `http://127.0.0.1:5173/`（`localhost` は使えません。末尾のスラッシュまで完全一致）
   - **Which API/SDKs**: Web API にチェック
   - 規約に同意して保存
3. アプリの **Settings** から **Client ID** をコピー（Client Secret は不要）。
4. 自分以外も使う場合は **User Management** にその人の Spotify アカウントのメールを追加（最大5人）。

### 2. Gemini API キー（任意）
1. Google AI Studio（https://aistudio.google.com/）で API キーを作成。
2. モデル名はアプリの設定で変更できます（既定 `gemini-3.8-flash`）。使えないと言われたら AI Studio で利用可能な Flash 系モデル名に変えてください。
3. キーなしでもルールベースで一通り動きます。

### 3. 起動
```bash
cd swipe-playlist
python3 -m http.server 5173 --bind 127.0.0.1
# または: npx serve -l tcp://127.0.0.1:5173
```
ブラウザで **http://127.0.0.1:5173/** を開く（`localhost:5173` で開くと Redirect URI 不一致になります）。

### 4. アプリ側の設定
右上の ⚙ で Client ID（と Gemini キー）を入れて保存 →「Spotify でログイン」。

## 操作
- 1曲カード: 右スワイプ / ♥ = 承認、左 / ✕ = スキップ
- 2曲カード: 左 = A、右 = B、「どちらも微妙」= どちらでもない
- キーボード: ← → ↓
- カード内のプレーヤーで試聴できます（ドラッグはプレーヤー以外の部分で）
- 途中で閉じても localStorage から再開。5枚以上答えると「ここまでで結果を見る」が出ます。

## Gemini キーをブラウザに置きたくない場合（任意）
`worker/` を Cloudflare Workers にデプロイ:
```bash
cd worker
npx wrangler deploy
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put PROXY_TOKEN   # 任意の合言葉
```
⚙ の「プロキシ経由で使う」に Worker の URL と合言葉を入れ、Gemini キー欄は空にします。

## 公開して使う場合
GitHub Pages などに置くなら、その HTTPS の URL（例 `https://you.github.io/swipe-playlist/`）も Redirect URI に追加してください。Spotify は HTTPS 以外ではループバック（127.0.0.1）しか許可しません。

## カスタマイズ
- テーマや問いかけ: `js/themes.js`
- フェーズの切り替え割合: `phaseOf()`
- スコアの重み: `engine.js` の `applyScore()`
- LLM への指示: `engine.js` の `llmBatch()` / `llmFinalize()` のプロンプト

## 注意
- アクセストークンと Gemini キーは localStorage に保存されます。共用 PC では使わないでください。
- リフレッシュトークンが失効すると再ログインを求めます。
- 再生 API は Spotify アプリを一度開いて再生可能な状態にしておく必要があります。
