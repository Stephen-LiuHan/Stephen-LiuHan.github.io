// 画面制御
import { loadSettings, saveSettings, redirectUri } from './config.js';
import * as auth from './auth.js';
import * as sp from './spotify.js';
import { GeminiClient } from './llm.js';
import { Engine } from './engine.js';
import { THEMES, PHASE_LABEL } from './themes.js';
import { attachSwipe, fling } from './swipe.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let settings = loadSettings();
let engine = null;
let results = [];
let committing = false;

// ---------- 共通 UI ----------
function show(name) {
  ['login', 'swipe', 'result'].forEach((v) => { $(`#view-${v}`).hidden = v !== name; });
}
function toast(msg, ms = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, ms);
}
function loading(on, msg = '読み込み中…') {
  $('#loading').hidden = !on;
  $('#loading-msg').textContent = msg;
}
function handleError(e) {
  console.error(e);
  if (e instanceof sp.AuthError) {
    auth.logout();
    show('login');
    toast('Spotify に再ログインしてください');
  } else {
    toast(e?.message || String(e), 6000);
  }
}
function makeLlm() {
  if (!settings.geminiKey && !settings.proxyUrl) return null;
  return new GeminiClient({ apiKey: settings.geminiKey, model: settings.geminiModel, proxyUrl: settings.proxyUrl, proxyToken: settings.proxyToken });
}

// ---------- 設定 ----------
function openSettings() {
  const f = $('#settings-form');
  for (const k of ['clientId', 'geminiKey', 'geminiModel', 'proxyUrl', 'proxyToken', 'totalCards']) f.elements[k].value = settings[k] ?? '';
  $('#redirect-hint').textContent = redirectUri();
  $('#settings').showModal();
}
function saveSettingsFromForm(e) {
  e.preventDefault();
  const f = e.target;
  settings = {
    ...settings,
    clientId: f.elements.clientId.value.trim(),
    geminiKey: f.elements.geminiKey.value.trim(),
    geminiModel: f.elements.geminiModel.value.trim() || 'gemini-3.8-flash',
    proxyUrl: f.elements.proxyUrl.value.trim(),
    proxyToken: f.elements.proxyToken.value.trim(),
    totalCards: Math.max(10, Math.min(100, Number(f.elements.totalCards.value) || 30)),
  };
  saveSettings(settings);
  if (engine) engine.llm = makeLlm();
  $('#settings').close();
  toast('設定を保存しました');
}

// ---------- スワイプ画面 ----------
async function startSession({ resume = true } = {}) {
  loading(true, 'Spotify からあなたの曲を集めています…');
  try {
    const me = await sp.getMe();
    $('#user-name').textContent = me.display_name || me.id;
    if (!resume) Engine.clearSaved();
    engine = new Engine({ llm: makeLlm(), total: Number(settings.totalCards) || 30 });
    await engine.init({ resume });
    show('swipe');
    $('#llm-badge').textContent = engine.llm ? 'AI出題' : 'ルール出題';
    loading(false);
    await renderNext();
  } catch (e) {
    handleError(e);
  } finally {
    loading(false);
  }
}

function updateProgress() {
  const n = engine.history.length;
  $('#progress-bar').style.width = `${Math.min(100, (n / engine.total) * 100)}%`;
  $('#progress-text').textContent = `${n} / ${engine.total}`;
  $('#btn-finish').hidden = n < 5;
}

function trackBlock(t, label) {
  return `
  <div class="track">
    ${label ? `<span class="badge">${label}</span>` : ''}
    <div class="track-row">
      <img class="art" src="${esc(t.image)}" alt="" draggable="false">
      <div class="meta">
        <div class="t-name">${esc(t.name)}</div>
        <div class="t-artist">${esc(t.artists.join(', '))}${t.year ? ` · ${esc(t.year)}` : ''}</div>
      </div>
    </div>
    <iframe class="embed" src="https://open.spotify.com/embed/track/${esc(t.id)}?utm_source=generator&theme=0" height="80"
      frameborder="0" loading="lazy" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"></iframe>
  </div>`;
}

function renderCard(card) {
  const el = document.createElement('div');
  el.className = `card ${card.type}`;
  const th = THEMES.find((t) => t.id === card.theme);
  const tr = card.trackIds.map((id) => engine.pool[id]);
  el.innerHTML = `
    <div class="card-head">
      ${card.discover ? '<span class="chip discover">🧭 探索</span>' : `<span class="phase">${PHASE_LABEL[card.phase] || ''}</span>`}
      ${th ? `<span class="chip">${th.emoji} ${esc(th.label)}</span>` : ''}
    </div>
    <h2 class="question">${esc(card.question)}</h2>
    ${card.note ? `<p class="note">${esc(card.note)}</p>` : ''}
    <div class="tracks">${card.type === 'pair' ? trackBlock(tr[0], '← A') + trackBlock(tr[1], 'B →') : trackBlock(tr[0])}</div>
    <div class="stamp stamp-right">${card.type === 'pair' ? 'B' : '承認'}</div>
    <div class="stamp stamp-left">${card.type === 'pair' ? 'A' : 'スキップ'}</div>`;
  return el;
}

function setControls(card) {
  const pair = card.type === 'pair';
  $('#btn-left').textContent = pair ? '◀ A' : '✕ スキップ';
  $('#btn-right').textContent = pair ? 'B ▶' : '♥ 承認';
  $('#btn-mid').hidden = !pair;
}

async function renderNext() {
  updateProgress();
  if (engine.done) return showResult();
  const stack = $('#card-stack');
  stack.innerHTML = '';

  let card = engine.queue[0];
  if (!card) {
    loading(true, engine.llm ? '次の質問を考えています…' : '次のカードを準備中…');
    try { card = await engine.nextCard(); } finally { loading(false); }
  }
  if (engine.lastLlmError) {
    toast(`AI出題に失敗したためルールで続行: ${engine.lastLlmError.slice(0, 80)}`, 5000);
    engine.lastLlmError = null;
  }
  if (!card) {
    toast('候補曲が足りなくなりました。結果へ進みます');
    return showResult();
  }

  const el = renderCard(card);
  stack.appendChild(el);
  setControls(card);
  attachSwipe(el, { onSwipe: (dir) => choose(dir) });
}

// dir: left / right / up(どちらも微妙)
async function choose(dir) {
  const card = engine?.queue[0];
  if (!card || committing) return;
  committing = true;
  try {
    const choice = card.type === 'pair'
      ? { left: 'A', right: 'B', up: 'none' }[dir]
      : { left: 'no', right: 'yes', up: 'no' }[dir];
    const el = $('#card-stack .card');
    if (el) await fling(el, dir);
    engine.answer(choice);
    await renderNext();
  } catch (e) {
    handleError(e);
  } finally {
    committing = false;
  }
}

// ---------- 結果画面 ----------
async function showResult() {
  show('result');
  $('#result-list').innerHTML = '';
  loading(true, engine.llm ? '好みを分析してテーマ別に分類中…' : 'テーマ別に分類中…');
  try {
    results = await engine.finalize();
  } catch (e) {
    handleError(e);
    results = [];
  } finally {
    loading(false);
  }
  if (engine.lastLlmError) {
    toast(`AI分類に失敗したためルールで分類: ${engine.lastLlmError.slice(0, 80)}`, 5000);
    engine.lastLlmError = null;
  }
  renderResults();
}

function renderResults() {
  const box = $('#result-list');
  if (!results.length) {
    box.innerHTML = '<p class="empty">テーマを作れるだけの回答がまだありません。「続けてスワイプ」でもう少し答えてみてください。</p>';
    return;
  }
  box.innerHTML = results.map((r, i) => `
    <section class="pl" data-i="${i}">
      <div class="pl-head">
        <input type="checkbox" class="pl-check" ${r.created ? 'disabled' : 'checked'} aria-label="作成する">
        <input class="pl-title" value="${esc(r.title)}" ${r.created ? 'disabled' : ''}>
      </div>
      <p class="pl-desc">${esc(r.description)}</p>
      <details>
        <summary>${r.tracks.length}曲</summary>
        <ol>${r.tracks.map((t, j) => `
          <li><span>${esc(t.name)} <small>${esc(t.artists.join(', '))}</small></span>
          ${r.created ? '' : `<button class="rm" data-j="${j}" aria-label="外す">×</button>`}</li>`).join('')}
        </ol>
      </details>
      <div class="pl-out">${r.created ? createdHtml(r.created) : ''}</div>
    </section>`).join('');
}

function createdHtml(pl) {
  const url = pl.external_urls?.spotify || `https://open.spotify.com/playlist/${pl.id}`;
  return `
    <div class="pl-actions">
      <a class="btn" href="${esc(url)}" target="_blank" rel="noopener">Spotifyで開く</a>
      <button class="btn play" data-uri="${esc(pl.uri)}" data-url="${esc(url)}">▶ 再生</button>
    </div>
    <iframe class="embed" src="https://open.spotify.com/embed/playlist/${esc(pl.id)}?utm_source=generator&theme=0" height="152"
      frameborder="0" loading="lazy" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"></iframe>`;
}

async function createSelected() {
  const targets = [...document.querySelectorAll('.pl')]
    .filter((s) => s.querySelector('.pl-check').checked)
    .map((s) => results[Number(s.dataset.i)])
    .filter((r) => !r.created);
  if (!targets.length) return toast('作成するテーマを選んでください');

  const btn = $('#btn-create');
  btn.disabled = true;
  try {
    for (const r of targets) {
      loading(true, `「${r.title}」を作成中…`);
      const pl = await sp.createPlaylist(r.title, r.description);
      await sp.addItems(pl.id, r.tracks.map((t) => t.uri));
      r.created = pl;
    }
    toast(`${targets.length}件のプレイリストを作成しました`);
  } catch (e) {
    handleError(e);
  } finally {
    loading(false);
    btn.disabled = false;
    renderResults();
  }
}

async function playPlaylist(btn) {
  try {
    await sp.play(btn.dataset.uri);
    toast('再生を開始しました');
  } catch (e) {
    if (e instanceof sp.AuthError) return handleError(e);
    // 404 NO_ACTIVE_DEVICE など: アプリ側で開いてもらう
    toast('再生できるデバイスが見つかりません。Spotify アプリで開きます', 5000);
    window.open(btn.dataset.url, '_blank', 'noopener');
  }
}

// ---------- イベント ----------
function bind() {
  $('#btn-login').addEventListener('click', () => auth.login().catch(handleError));
  $('#btn-settings').addEventListener('click', openSettings);
  $('#settings-form').addEventListener('submit', saveSettingsFromForm);
  $('#btn-settings-cancel').addEventListener('click', () => $('#settings').close());
  $('#btn-logout').addEventListener('click', () => { auth.logout(); show('login'); });

  $('#btn-left').addEventListener('click', () => choose('left'));
  $('#btn-right').addEventListener('click', () => choose('right'));
  $('#btn-mid').addEventListener('click', () => choose('up'));
  $('#btn-finish').addEventListener('click', () => showResult());
  $('#btn-restart').addEventListener('click', () => {
    if (confirm('スワイプ履歴を消して最初からやり直しますか？')) startSession({ resume: false });
  });
  document.addEventListener('keydown', (e) => {
    if ($('#view-swipe').hidden || $('#settings').open) return;
    if (e.key === 'ArrowLeft') choose('left');
    if (e.key === 'ArrowRight') choose('right');
    if (e.key === 'ArrowDown' && engine?.queue[0]?.type === 'pair') choose('up');
  });

  $('#btn-create').addEventListener('click', createSelected);
  $('#btn-continue').addEventListener('click', async () => {
    engine.total += 10; // 10枚追加で続ける
    engine.save();
    show('swipe');
    await renderNext();
  });
  $('#btn-new').addEventListener('click', () => {
    if (confirm('新しいセッションを始めますか？（作成済みのプレイリストは残ります）')) startSession({ resume: false });
  });
  $('#result-list').addEventListener('click', (e) => {
    const rm = e.target.closest('.rm');
    if (rm) {
      const i = Number(rm.closest('.pl').dataset.i);
      results[i].tracks.splice(Number(rm.dataset.j), 1);
      renderResults();
      document.querySelector(`.pl[data-i="${i}"] details`).open = true;
    }
    const play = e.target.closest('.play');
    if (play) playPlaylist(play);
  });
  $('#result-list').addEventListener('input', (e) => {
    if (e.target.classList.contains('pl-title')) results[Number(e.target.closest('.pl').dataset.i)].title = e.target.value;
  });
}

async function main() {
  bind();
  try { await auth.handleCallback(); } catch (e) { toast(e.message, 6000); }
  if (!settings.clientId) { show('login'); openSettings(); return; }
  if (!auth.isLoggedIn()) { show('login'); return; }
  await startSession();
}

main();
