// 質問エンジン：候補プール管理・カード生成（LLM / ルールベース）・スコアリング・テーマ分類
import { THEMES, AXES, BASIC_QUESTIONS, phaseOf } from './themes.js';
import * as sp from './spotify.js';

const SESSION_KEY = 'swipe_session_v1';
const THEME_IDS = THEMES.map((t) => t.id);
const AXIS_IDS = AXES.map((a) => a.id);

const rand = (arr) => arr[Math.floor(Math.random() * arr.length)];
const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
let seq = 0;
const newId = () => `c${Date.now().toString(36)}${(seq++).toString(36)}`;

// ---- LLM 出力スキーマ ----
const TRACK_REF = {
  type: 'object',
  properties: {
    pool_id: { type: 'string', description: '候補リストまたは高評価リストの pool_id。新曲提案なら空文字' },
    title: { type: 'string', description: '新曲提案のときの曲名' },
    artist: { type: 'string', description: '新曲提案のときのアーティスト名' },
  },
};

const BATCH_SCHEMA = {
  type: 'object',
  properties: {
    cards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['single', 'pair'] },
          question: { type: 'string', description: '日本語の短い問いかけ（30字以内）' },
          theme: { type: 'string', enum: [...THEME_IDS, 'none'] },
          axis: { type: 'string', enum: [...AXIS_IDS, 'none'] },
          tracks: { type: 'array', items: TRACK_REF },
        },
        required: ['type', 'question', 'theme', 'axis', 'tracks'],
      },
    },
  },
  required: ['cards'],
};

const FINAL_SCHEMA = {
  type: 'object',
  properties: {
    playlists: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          theme: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          pool_ids: { type: 'array', items: { type: 'string' } },
          suggestions: {
            type: 'array',
            items: { type: 'object', properties: { title: { type: 'string' }, artist: { type: 'string' } }, required: ['title', 'artist'] },
          },
        },
        required: ['theme', 'title', 'description', 'pool_ids'],
      },
    },
  },
  required: ['playlists'],
};

export class Engine {
  constructor({ llm, total }) {
    this.llm = llm;
    this.total = total;
    this.lastLlmError = null;
    this._refilling = null;
    this.reset();
  }

  reset() {
    this.pool = {};          // id -> track
    this.order = [];         // 出題順
    this.history = [];       // 回答履歴
    this.scores = {};        // id -> { like, themes:{}, axes:{} }
    this.asked = {};         // theme -> [trackId]
    this.queue = [];         // 出題待ちカード
    this.expandedArtists = [];
  }

  // ---- 永続化（途中再開用） ----
  save() {
    const { pool, order, history, scores, asked, queue, expandedArtists, total } = this;
    localStorage.setItem(SESSION_KEY, JSON.stringify({ pool, order, history, scores, asked, queue, expandedArtists, total }));
  }
  static clearSaved() { localStorage.removeItem(SESSION_KEY); }

  async init({ resume = true } = {}) {
    if (resume) {
      try {
        const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
        if (saved?.order?.length) { Object.assign(this, saved); return; }
      } catch { /* 壊れていたら作り直す */ }
    }
    this.reset();
    await this.buildPool();
    this.save();
  }

  // ---- 候補プール ----
  async buildPool() {
    const src = ['top_short', 'top_medium', 'top_long', 'saved'];
    const results = await Promise.allSettled([
      sp.getTopTracks('short_term'),
      sp.getTopTracks('medium_term'),
      sp.getTopTracks('long_term'),
      sp.getSavedTracks(),
    ]);
    const authFail = results.find((r) => r.status === 'rejected' && r.reason instanceof sp.AuthError);
    if (authFail) throw authFail.reason;
    results.forEach((r, i) => r.status === 'fulfilled' && r.value.forEach((t) => this.addTrack(t, src[i])));

    if (this.order.length < 12) { // 再生履歴が少ないアカウント向けの種
      for (const q of ['J-POP', 'city pop', 'rock', 'anime', 'hip hop', 'R&B']) {
        (await sp.searchTracks(q, 10)).forEach((t) => this.addTrack(t, 'seed'));
      }
    }
    shuffle(this.order);
  }

  addTrack(t, source) {
    if (!t) return null;
    if (this.pool[t.id]) return this.pool[t.id];
    this.pool[t.id] = { ...t, source };
    this.order.push(t.id);
    return this.pool[t.id];
  }

  // 高評価アーティストの別曲を検索して探索範囲を広げる
  async expandPool() {
    const artists = [];
    for (const id of this.likedIds()) {
      const name = this.pool[id].artists[0];
      if (name && !this.expandedArtists.includes(name) && !artists.includes(name)) artists.push(name);
      if (artists.length >= 3) break;
    }
    for (const name of artists) {
      this.expandedArtists.push(name);
      try {
        (await sp.searchTracks(`artist:"${name}"`, 10)).forEach((t) => this.addTrack(t, 'explore'));
      } catch (e) {
        if (e instanceof sp.AuthError) throw e;
        console.warn(e);
      }
    }
  }

  // ---- 状態参照 ----
  get done() { return this.history.length >= this.total; }

  usedIds() {
    const s = new Set();
    this.history.forEach((h) => h.trackIds.forEach((i) => s.add(i)));
    this.queue.forEach((c) => c.trackIds.forEach((i) => s.add(i)));
    return s;
  }
  unseen() { const u = this.usedIds(); return this.order.filter((id) => !u.has(id)); }
  score(id) { return (this.scores[id] ??= { like: 0, themes: {}, axes: {} }); }
  likedIds() {
    return Object.entries(this.scores)
      .filter(([id, s]) => s.like > 0 && this.pool[id])
      .sort((a, b) => b[1].like - a[1].like)
      .map(([id]) => id);
  }
  fmt(id) {
    const t = this.pool[id];
    return `${t.name} / ${t.artists.join(', ')}${t.year ? ` (${t.year})` : ''}`;
  }

  // ---- 出題 ----
  async nextCard() {
    if (this.done) return null;
    if (!this.queue.length) await this.refill();
    return this.queue[0] || null;
  }

  answer(choice) {
    const card = this.queue.shift();
    if (!card) return;
    this.history.push({ ...card, choice, at: Date.now() });
    this.applyScore(card, choice);
    if (card.theme) {
      const a = (this.asked[card.theme] ??= []);
      card.trackIds.forEach((id) => !a.includes(id) && a.push(id));
    }
    this.save();
    // 残りが少なくなったら裏で次のカードを先読み
    const slots = this.total - this.history.length - this.queue.length;
    if (this.queue.length < 3 && slots > 0) this.refill().catch((e) => console.warn(e));
  }

  applyScore(card, choice) {
    const bump = (id, like, themeD, axisD) => {
      const s = this.score(id);
      s.like += like;
      if (card.theme && themeD) s.themes[card.theme] = (s.themes[card.theme] || 0) + themeD;
      if (card.axis && axisD) s.axes[card.axis] = (s.axes[card.axis] || 0) + axisD;
    };
    const [a, b] = card.trackIds;
    if (card.type === 'single') {
      if (choice === 'yes') bump(a, 1, 2, 1);
      else bump(a, card.phase === 'basic' ? -1 : -0.25, -1, -0.5);
    } else if (choice === 'A' || choice === 'B') {
      const [w, l] = choice === 'A' ? [a, b] : [b, a];
      bump(w, 1, 2, 1);
      bump(l, -0.5, -1, -0.5);
    } else {
      bump(a, -0.5, -1, 0);
      bump(b, -0.5, -1, 0);
    }
  }

  refill() {
    if (this._refilling) return this._refilling;
    this._refilling = (async () => {
      const n = Math.min(5, this.total - this.history.length - this.queue.length);
      if (n <= 0) return;
      let cards = [];
      if (this.llm) {
        try { cards = await this.llmBatch(n); } catch (e) {
          if (e instanceof sp.AuthError) throw e;
          console.warn('LLM 失敗 → ルールベース', e);
          this.lastLlmError = e.message;
        }
      }
      if (!cards.length) cards = await this.ruleBatch(n);
      this.queue.push(...cards.slice(0, n));
      this.save();
    })().finally(() => { this._refilling = null; });
    return this._refilling;
  }

  leastAskedTheme(pending) {
    const count = Object.fromEntries(THEME_IDS.map((id) => [id, 0]));
    [...this.history, ...this.queue, ...pending].forEach((c) => c.theme && count[c.theme]++);
    return THEMES.reduce((min, t) => (count[t.id] < count[min.id] ? t : min), THEMES[0]);
  }

  // LLM なしでも動くルールベースの出題
  async ruleBatch(n) {
    if (this.unseen().length < 12) await this.expandPool();
    const cards = [];
    const taken = new Set();
    const pickUnseen = () => {
      const id = this.unseen().find((i) => !taken.has(i));
      if (id) taken.add(id);
      return id;
    };
    const pickForTheme = (theme) => {
      const asked = new Set(this.asked[theme] || []);
      const id = this.likedIds().find((i) => !asked.has(i) && !taken.has(i)) ?? pickUnseen();
      if (id) taken.add(id);
      return id;
    };

    for (let k = 0; k < n; k++) {
      const pos = this.history.length + this.queue.length + k;
      const phase = phaseOf(pos, this.total);
      let card;
      if (phase === 'basic') {
        const pair = k % 2 === 0;
        const ids = pair ? [pickUnseen(), pickUnseen()] : [pickUnseen()];
        if (ids.some((x) => !x)) continue;
        card = { type: pair ? 'pair' : 'single', question: rand(BASIC_QUESTIONS[pair ? 'pair' : 'single']), theme: null, axis: null, trackIds: ids };
      } else if (phase === 'axis') {
        const axis = AXES[pos % AXES.length];
        const liked = this.likedIds().filter((i) => !taken.has(i));
        const a = liked.length ? liked[Math.floor(Math.random() * Math.min(liked.length, 10))] : pickUnseen();
        if (a) taken.add(a);
        const b = pickUnseen();
        if (!a || !b) continue;
        card = { type: 'pair', question: axis.q, theme: null, axis: axis.id, trackIds: shuffle([a, b]) };
      } else {
        const theme = this.leastAskedTheme(cards);
        const pair = Math.random() < 0.3;
        const ids = pair ? [pickForTheme(theme.id), pickForTheme(theme.id)] : [pickForTheme(theme.id)];
        if (ids.some((x) => !x)) continue;
        card = { type: pair ? 'pair' : 'single', question: rand(pair ? theme.pairQ : theme.singleQ), theme: theme.id, axis: null, trackIds: ids };
      }
      cards.push({ id: newId(), phase, ...card });
    }
    return cards;
  }

  // LLM がスワイプ履歴を見て次の質問と候補曲を決める
  async llmBatch(n) {
    const start = this.history.length + this.queue.length;
    const phases = Array.from({ length: n }, (_, k) => phaseOf(start + k, this.total));
    if (this.unseen().length < 20) await this.expandPool();

    const recent = this.history.slice(-30).map((h) => ({
      question: h.question, theme: h.theme, axis: h.axis, type: h.type,
      tracks: h.trackIds.map((id) => this.fmt(id)), choice: h.choice,
    }));
    const liked = this.likedIds().slice(0, 25).map((id) => ({
      pool_id: id, track: this.fmt(id), like: this.scores[id].like, themes: this.scores[id].themes,
      already_asked_themes: THEME_IDS.filter((t) => (this.asked[t] || []).includes(id)),
    }));
    const candidates = this.unseen().slice(0, 60).map((id) => ({ pool_id: id, track: this.fmt(id) }));

    const prompt = `あなたは音楽の好みを探るスワイプ式アプリの出題者です。
ユーザーはカードを右（承認）/左（スキップ）でスワイプします。pair カードは左=A（1曲目）、右=B（2曲目）を選びます。
次の ${n} 枚のカードを作ってください。各カードのフェーズは順に ${JSON.stringify(phases)} です。

# フェーズごとの方針
- basic: 「どっちが好き？」「この曲、好き？」のような単純な好み確認。theme と axis は none。候補リストから幅広いジャンル・年代を混ぜる。
- axis: 「テンションが上がるのは？」のように雰囲気の軸で比較する pair 中心。axis を ${AXIS_IDS.join('/')} から指定。
- scene: 具体的な利用シーンで聞く（例:「カラオケで歌いたいのは？」「車で運転している時に聞きたいのは？」）。theme を ${THEME_IDS.join('/')} から必ず指定。高評価曲がそのシーンに合うかを確かめつつ、回答が少ないテーマを優先。

# 曲の選び方
- tracks は single なら1件、pair なら2件。
- 原則として「候補リスト」か「高評価リスト」の pool_id を使う（scene では、まだそのテーマで聞いていない高評価曲を優先）。
- 好みを広げる探索として、合計2件まで、リストにない実在の曲を title と artist で提案してよい（pool_id は空文字）。架空の曲は禁止。
- 同じ曲を複数カードで使わない。question は日本語30字以内で、フェーズに合った自然な問いかけにする。

# データ
直近の回答: ${JSON.stringify(recent)}
高評価リスト: ${JSON.stringify(liked)}
候補リスト: ${JSON.stringify(candidates)}`;

    const out = await this.llm.json(prompt, BATCH_SCHEMA);
    const cards = [];
    const usedNow = this.usedIds();
    for (const [k, c] of (out.cards || []).slice(0, n).entries()) {
      const want = c.type === 'pair' ? 2 : 1;
      const ids = [];
      for (const ref of c.tracks || []) {
        if (ids.length >= want) break;
        let t = ref.pool_id ? this.pool[ref.pool_id] : null;
        if (!t && ref.title) {
          try {
            const found = await sp.searchTrack(ref.title, ref.artist);
            if (found) t = this.addTrack(found, 'llm');
          } catch (e) {
            if (e instanceof sp.AuthError) throw e;
            console.warn(e);
          }
        }
        // basic/axis では出題済みの曲を避ける（scene では高評価曲の再利用を許可）
        if (t && !ids.includes(t.id) && (phases[k] === 'scene' || !usedNow.has(t.id))) ids.push(t.id);
      }
      if (ids.length !== want) continue;
      ids.forEach((id) => usedNow.add(id));
      cards.push({
        id: newId(),
        phase: phases[k] || phases.at(-1),
        type: c.type,
        question: String(c.question || '').slice(0, 60) || 'どっちが好き？',
        theme: THEME_IDS.includes(c.theme) ? c.theme : null,
        axis: AXIS_IDS.includes(c.axis) ? c.axis : null,
        trackIds: ids,
      });
    }
    return cards;
  }

  // ---- 最終出力：テーマ別プレイリスト案 ----
  relevantIds() {
    return Object.entries(this.scores)
      .filter(([id, s]) => this.pool[id] && (s.like > 0 || Object.values(s.themes).some((v) => v > 0)))
      .map(([id]) => id);
  }

  async finalize() {
    if (this.llm) {
      try {
        const r = await this.llmFinalize();
        if (r.length) return r;
      } catch (e) {
        if (e instanceof sp.AuthError) throw e;
        console.warn('LLM 分類失敗 → ルールベース', e);
        this.lastLlmError = e.message;
      }
    }
    return this.ruleFinalize();
  }

  ruleFinalize() {
    const ids = this.relevantIds();
    const out = [];
    for (const th of THEMES) {
      const scored = ids.map((id) => {
        const s = this.scores[id];
        const direct = s.themes[th.id];
        if (direct !== undefined) return [id, direct > 0 ? direct * 2 + s.like * 0.5 : -1];
        const hint = AXES.filter((a) => a.hints.includes(th.id)).reduce((acc, a) => acc + (s.axes[a.id] || 0), 0);
        return [id, hint > 0 && s.like > 0 ? hint + s.like * 0.3 : -1];
      }).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 30);
      if (scored.length >= 3) {
        out.push({ theme: th.id, title: `${th.emoji} ${th.label}セット`, description: `スワイプで選んだ「${th.label}」向けの曲`, tracks: scored.map(([id]) => this.pool[id]) });
      }
    }
    const fav = this.likedIds().slice(0, 50).map((id) => this.pool[id]);
    if (fav.length) out.push({ theme: 'favorites', title: '💚 スワイプで選んだお気に入り', description: '承認した曲のまとめ', tracks: fav });
    return out;
  }

  async llmFinalize() {
    const ids = this.relevantIds().slice(0, 120);
    if (!ids.length) return [];
    const items = ids.map((id) => {
      const s = this.scores[id];
      return { pool_id: id, track: this.fmt(id), like: s.like, themes: s.themes, axes: s.axes };
    });
    const disliked = Object.entries(this.scores).filter(([id, s]) => s.like < 0 && this.pool[id]).slice(0, 20).map(([id]) => this.fmt(id));
    const themeList = THEMES.map((t) => `${t.id}=${t.label}`).join(', ');

    const prompt = `スワイプ結果からユーザーの音楽の好みを読み取り、テーマ別のプレイリスト案を作ってください。

# ルール
- テーマ候補: ${themeList}。根拠のあるテーマだけ作る。どれにも当てはまらない明確な傾向があれば独自テーマ（theme は英小文字のid）を1つまで追加してよい。
- 各プレイリストは pool_ids に「曲リスト」の pool_id だけを使い、8〜30曲（足りなければ3曲以上）。themes スコアが正の曲は優先、負の曲はそのテーマに入れない。
- suggestions には好みに合いそうで曲リストにない実在の曲を最大3曲（title, artist）。架空の曲は禁止。
- title は日本語で絵文字1つ付き・25字以内の魅力的な名前、description は好みの傾向が伝わる日本語80字以内。

# データ
曲リスト（スコア付き）: ${JSON.stringify(items)}
好まれなかった曲の例: ${JSON.stringify(disliked)}`;

    const out = await this.llm.json(prompt, FINAL_SCHEMA);
    const result = [];
    for (const p of out.playlists || []) {
      const tracks = [];
      const seen = new Set();
      for (const id of p.pool_ids || []) {
        if (this.pool[id] && !seen.has(id)) { seen.add(id); tracks.push(this.pool[id]); }
      }
      for (const s of (p.suggestions || []).slice(0, 3)) {
        try {
          const t = await sp.searchTrack(s.title, s.artist);
          if (t && !seen.has(t.id)) { seen.add(t.id); tracks.push(this.addTrack(t, 'llm')); }
        } catch (e) {
          if (e instanceof sp.AuthError) throw e;
          console.warn(e);
        }
      }
      if (tracks.length >= 3) {
        result.push({ theme: p.theme, title: String(p.title).slice(0, 60), description: String(p.description || '').slice(0, 200), tracks });
      }
    }
    return result;
  }
}
