// 質問エンジン：候補プール管理・カード生成（LLM / ルールベース）・スコアリング・テーマ分類
import { THEMES, AXES, BASIC_QUESTIONS, DISCOVER_QUESTIONS, DISCOVER_GENRES, phaseOf, isDiscoverSlot } from './themes.js';
import * as sp from './spotify.js';

const SESSION_KEY = 'swipe_session_v2';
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

// 1セッション内で同じ曲を出す上限（シーン別で高評価曲を聞き直す分を含む）
const MAX_APPEAR = 2;

// ユーザーのライブラリ由来の曲（探索カードでは出さない）
const LIBRARY_SOURCES = new Set(['top_short', 'top_medium', 'top_long', 'saved']);

// 反応がよかったジャンルほど選ばれやすく、まだ試していないジャンルも少し優先
function pickGenre(stats, exclude) {
  const list = DISCOVER_GENRES.filter((g) => !exclude.has(g.q));
  const w = list.map((g) => {
    const s = stats[g.q];
    if (!s) return 1.2;
    return Math.max(0.15, 1 + 2 * s.yes - 0.8 * s.no);
  });
  let r = Math.random() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < list.length; i++) { if ((r -= w[i]) <= 0) return list[i]; }
  return list[list.length - 1];
}

// セッションをまたいで「出題済みの曲」を覚えておく（次回は後回しにする）
const SHOWN_KEY = 'shown_tracks_v1';
function loadShown() {
  try { return JSON.parse(localStorage.getItem(SHOWN_KEY) || '{}'); } catch { return {}; }
}
function markShown(ids) {
  const m = loadShown();
  const now = Date.now();
  ids.forEach((id) => { m[id] = now; });
  const entries = Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 3000);
  try { localStorage.setItem(SHOWN_KEY, JSON.stringify(Object.fromEntries(entries))); } catch { /* 容量超過は無視 */ }
}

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
BATCH_SCHEMA.properties.discoveries = {
  type: 'array',
  description: '探索カード用の、ユーザーのライブラリにない実在の曲',
  items: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      artist: { type: 'string' },
      note: { type: 'string', description: 'ジャンルや雰囲気の短い紹介（日本語20字以内）' },
      genre: { type: 'string', enum: [...DISCOVER_GENRES.map((g) => g.q), 'other'] },
    },
    required: ['title', 'artist', 'note', 'genre'],
  },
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
    this.genreStats = {};    // 探索ジャンル -> { yes, no }
  }

  // ---- 永続化（途中再開用） ----
  save() {
    const { pool, order, history, scores, asked, queue, expandedArtists, genreStats, total } = this;
    localStorage.setItem(SESSION_KEY, JSON.stringify({ pool, order, history, scores, asked, queue, expandedArtists, genreStats, total }));
  }
  static clearSaved() { localStorage.removeItem(SESSION_KEY); }

  async init({ resume = true } = {}) {
    if (resume) {
      try {
        const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
        if (saved?.order?.length) { Object.assign(this, saved); this.genreStats ??= {}; return; }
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
      sp.getSavedTracksRandom(3), // ライブラリ全体からランダムに
    ]);
    const authFail = results.find((r) => r.status === 'rejected' && r.reason instanceof sp.AuthError);
    if (authFail) throw authFail.reason;
    results.forEach((r, i) => r.status === 'fulfilled' && r.value.forEach((t) => this.addTrack(t, src[i])));

    if (this.order.length < 12) { // 再生履歴が少ないアカウント向けの種
      for (const q of ['J-POP', 'city pop', 'rock', 'anime', 'hip hop', 'R&B']) {
        (await sp.searchTracks(q, 10)).forEach((t) => this.addTrack(t, 'seed'));
      }
    }

    // 最近よく聴くアーティストの「まだ聴いていない曲」も混ぜる
    const topArtists = [...new Set(this.order.map((id) => this.pool[id].artists[0]).filter(Boolean))];
    for (const name of shuffle(topArtists).slice(0, 3)) {
      this.expandedArtists.push(name);
      try { (await sp.searchTracks(`artist:"${name}"`, 10)).forEach((t) => this.addTrack(t, 'explore')); } catch (e) {
        if (e instanceof sp.AuthError) throw e;
      }
    }

    // ランダムに並べたうえで、過去のセッションで出した曲ほど後ろへ回す
    const shown = loadShown();
    shuffle(this.order);
    this.order.sort((a, b) => (shown[a] || 0) - (shown[b] || 0));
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

  // この曲が今セッションで（出題待ち・作成中のカードも含めて）何回出ているか
  appearCount(id, pending = []) {
    let n = 0;
    for (const c of [...this.history, ...this.queue, ...pending]) if (c.trackIds.includes(id)) n++;
    return n;
  }
  // 直前のカードに出た曲（連続で同じ曲を出さない）
  recentIds(pending = []) {
    const last = [...this.history, ...this.queue, ...pending].slice(-2);
    return new Set(last.flatMap((c) => c.trackIds));
  }
  // 再出題してよい高評価曲（上限未満・直近に出ていない）をランダムな順で
  reusableLiked(pending = [], exclude = new Set()) {
    const recent = this.recentIds(pending);
    const ids = this.likedIds().slice(0, 20)
      .filter((id) => !exclude.has(id) && !recent.has(id) && this.appearCount(id, pending) < MAX_APPEAR);
    return shuffle(ids);
  }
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
    markShown(card.trackIds);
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
    if (card.genre) {
      const g = (this.genreStats[card.genre] ??= { yes: 0, no: 0 });
      g[choice === 'yes' ? 'yes' : 'no']++;
    }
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

  isLibrary(id) { return LIBRARY_SOURCES.has(this.pool[id]?.source); }

  // 探索に出してよい曲か（今回・過去に未出題、かつライブラリ外）
  isFreshDiscovery(t, pending = []) {
    if (!t) return false;
    const used = this.usedIds();
    pending.forEach((c) => c.trackIds.forEach((i) => used.add(i)));
    return !used.has(t.id) && !loadShown()[t.id] && !(this.pool[t.id] && this.isLibrary(t.id));
  }

  // 探索カード：ライブラリにない曲を1曲選んで「こういう曲好き？」と聞く
  async discoverCard(pending = []) {
    const ok = (t) => this.isFreshDiscovery(t, pending);
    const make = (t, note, genre) => {
      this.addTrack(t, 'discover');
      return { type: 'single', question: rand(DISCOVER_QUESTIONS), theme: null, axis: null, trackIds: [t.id], discover: true, genre, note };
    };

    try {
      // 探索で気に入った曲があれば、たまにそのアーティストを深掘り
      const likedFinds = this.likedIds().filter((id) => this.pool[id].source === 'discover');
      if (likedFinds.length && Math.random() < 0.4) {
        const src = this.pool[rand(likedFinds)];
        const name = src.artists[0];
        const t = shuffle(await sp.searchTracks(`artist:"${name}"`, 10)).find(ok);
        if (t) return make(t, `「${src.name}」が気に入ったなら`, null);
      }
      const tried = new Set();
      for (let attempt = 0; attempt < 3; attempt++) {
        const g = pickGenre(this.genreStats, tried);
        tried.add(g.q);
        let hits = await sp.searchTracks(`genre:"${g.q}"`, 10, Math.floor(Math.random() * 200));
        if (!hits.length) hits = await sp.searchTracks(g.q, 10, Math.floor(Math.random() * 50));
        const t = shuffle(hits).find(ok);
        if (t) return make(t, `${g.label}${t.year ? ` · ${t.year}年` : ''}`, g.q);
      }
    } catch (e) {
      if (e instanceof sp.AuthError) throw e;
      console.warn('探索カードの曲が見つからない', e);
    }
    return null;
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
    // シーン別: 半分は高評価曲の聞き直し、半分は新しい曲
    const pickForTheme = (theme) => {
      const exclude = new Set([...(this.asked[theme] || []), ...taken]);
      const reuse = Math.random() < 0.5 ? this.reusableLiked(cards, exclude)[0] : undefined;
      const id = reuse ?? pickUnseen() ?? this.reusableLiked(cards, exclude)[0];
      if (id) taken.add(id);
      return id;
    };

    for (let k = 0; k < n; k++) {
      const pos = this.history.length + this.queue.length + k;
      const phase = phaseOf(pos, this.total);
      let card;
      if (isDiscoverSlot(pos)) {
        card = await this.discoverCard(cards);
        if (card) { card.trackIds.forEach((i) => taken.add(i)); cards.push({ id: newId(), phase, ...card }); continue; }
      }
      if (phase === 'basic') {
        const pair = k % 2 === 0;
        const ids = pair ? [pickUnseen(), pickUnseen()] : [pickUnseen()];
        if (ids.some((x) => !x)) continue;
        card = { type: pair ? 'pair' : 'single', question: rand(BASIC_QUESTIONS[pair ? 'pair' : 'single']), theme: null, axis: null, trackIds: ids };
      } else if (phase === 'axis') {
        const axis = AXES[pos % AXES.length];
        const a = (Math.random() < 0.5 ? this.reusableLiked(cards, taken)[0] : undefined) ?? pickUnseen();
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
    const allPhases = Array.from({ length: n }, (_, k) => phaseOf(start + k, this.total));
    const slots = Array.from({ length: n }, (_, k) => isDiscoverSlot(start + k));
    const phases = allPhases.filter((_, k) => !slots[k]); // 通常カードのフェーズ
    const nDisc = slots.filter(Boolean).length;
    if (this.unseen().length < 20) await this.expandPool();
    const discoverLog = this.history.filter((h) => h.discover).slice(-15)
      .map((h) => ({ track: this.fmt(h.trackIds[0]), note: h.note, liked: h.choice === 'yes' }));

    const recent = this.history.slice(-30).map((h) => ({
      question: h.question, theme: h.theme, axis: h.axis, type: h.type,
      tracks: h.trackIds.map((id) => this.fmt(id)), choice: h.choice,
    }));
    const liked = this.reusableLiked().slice(0, 15).map((id) => ({
      pool_id: id, track: this.fmt(id), like: this.scores[id].like, themes: this.scores[id].themes,
      already_asked_themes: THEME_IDS.filter((t) => (this.asked[t] || []).includes(id)),
    }));
    const candidates = this.unseen().slice(0, 60).map((id) => ({ pool_id: id, track: this.fmt(id) }));

    const prompt = `あなたは音楽の好みを探るスワイプ式アプリの出題者です。
ユーザーはカードを右（承認）/左（スキップ）でスワイプします。pair カードは左=A（1曲目）、右=B（2曲目）を選びます。
cards に ${phases.length} 枚のカードを作ってください。各カードのフェーズは順に ${JSON.stringify(phases)} です。
${nDisc ? `さらに discoveries に、探索カード用の曲を ${nDisc + 2} 曲提案してください（後述）。` : 'discoveries は空配列にしてください。'}

# フェーズごとの方針
- basic: 「どっちが好き？」「この曲、好き？」のような単純な好み確認。theme と axis は none。候補リストから幅広いジャンル・年代を混ぜる。
- axis: 「テンションが上がるのは？」のように雰囲気の軸で比較する pair 中心。axis を ${AXIS_IDS.join('/')} から指定。
- scene: 具体的な利用シーンで聞く（例:「カラオケで歌いたいのは？」「車で運転している時に聞きたいのは？」）。theme を ${THEME_IDS.join('/')} から必ず指定。高評価曲がそのシーンに合うかを確かめつつ、回答が少ないテーマを優先。

# 曲の選び方
- tracks は single なら1件、pair なら2件。
- 原則として「候補リスト」か「高評価リスト」の pool_id を使う（scene では、まだそのテーマで聞いていない高評価曲を優先）。
- 好みを広げる探索として、合計2件まで、リストにない実在の曲を title と artist で提案してよい（pool_id は空文字）。架空の曲は禁止。
- 同じ曲を複数カードで使わない。カードの半分以上は候補リストのまだ出していない曲にする。question は日本語30字以内で、フェーズに合った自然な問いかけにする。

# 探索カード（discoveries）
- 画面では「こういう曲好き？」と1曲ずつ聞く。ユーザーのライブラリ（高評価・候補リスト）にない、実在する曲だけ。
- 好みに近いけれど知らなそうな曲と、普段と違うジャンルの曲を混ぜる。探索の反応で好評だったジャンルや雰囲気は深掘りし、不評だったものは避ける。
- note はジャンル・年代・雰囲気の短い紹介。genre は近いものを選び、無ければ other。

# データ
探索の反応: ${JSON.stringify(discoverLog)}
ジャンル別の反応: ${JSON.stringify(this.genreStats)}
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
        if (!t || ids.includes(t.id)) continue;
        // 新しい曲はそのまま採用。出題済みの曲は、高評価・上限未満・直近に出ていない場合だけ再利用
        const fresh = !usedNow.has(t.id);
        const reusable = phases[k] !== 'basic' && (this.scores[t.id]?.like || 0) > 0
          && this.appearCount(t.id, cards) < MAX_APPEAR && !this.recentIds(cards).has(t.id);
        if (fresh || reusable) ids.push(t.id);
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

    // 探索枠を差し込んで、元の並び順どおりに組み立てる
    const pool = [...(out.discoveries || [])];
    const result = [];
    let ni = 0;
    for (let k = 0; k < n; k++) {
      if (slots[k]) {
        let card = null;
        while (!card && pool.length) {
          const d = pool.shift();
          try {
            const t = await sp.searchTrack(d.title, d.artist);
            if (this.isFreshDiscovery(t, [...cards, ...result])) {
              this.addTrack(t, 'discover');
              card = {
                type: 'single', question: rand(DISCOVER_QUESTIONS), theme: null, axis: null, trackIds: [t.id],
                discover: true, note: String(d.note || '').slice(0, 30), genre: DISCOVER_GENRES.some((g) => g.q === d.genre) ? d.genre : null,
              };
            }
          } catch (e) {
            if (e instanceof sp.AuthError) throw e;
          }
        }
        card ??= await this.discoverCard([...cards, ...result]);
        if (card) result.push({ id: newId(), phase: allPhases[k], ...card });
      } else if (cards[ni]) {
        result.push({ ...cards[ni++], phase: allPhases[k] });
      }
    }
    return result;
  }

  // ---- 最終出力：テーマ別プレイリスト案 ----
  relevantIds() {
    return Object.entries(this.scores)
      .filter(([id, s]) => this.pool[id] && (s.like > 0 || Object.values(s.themes).some((v) => v > 0)))
      .map(([id]) => id);
  }

  async finalize() {
    return this.withDiscoveries(await this.finalizeThemes());
  }

  // 探索で気に入った曲を「新しく見つけた曲」プレイリストにまとめる
  withDiscoveries(list) {
    const finds = this.likedIds().filter((id) => this.pool[id].source === 'discover').map((id) => this.pool[id]);
    if (finds.length >= 2 && !list.some((p) => p.theme === 'discoveries')) {
      list.push({ theme: 'discoveries', title: '🧭 スワイプで新しく見つけた曲', description: '探索カードで「好き」と答えた、ライブラリになかった曲', tracks: finds });
    }
    return list;
  }

  async finalizeThemes() {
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
