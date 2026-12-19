// Spotify Web API クライアント（Personal tier で使えるエンドポイントのみ使用）
import { getAccessToken } from './auth.js';

const BASE = 'https://api.spotify.com/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AuthError extends Error {}

async function api(path, { method = 'GET', body, query } = {}) {
  const url = new URL(BASE + path);
  if (query) Object.entries(query).forEach(([k, v]) => v != null && url.searchParams.set(k, v));

  for (let attempt = 0; attempt < 4; attempt++) {
    const token = await getAccessToken();
    if (!token) throw new AuthError('ログインが必要です');

    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.status === 429) { // レート制限: Retry-After 秒待って再試行
      const wait = Number(res.headers.get('Retry-After')) || 2;
      await sleep(Math.min(wait, 30) * 1000);
      continue;
    }
    if (res.status === 401) throw new AuthError('トークンが無効です');
    const text = await res.text();
    if (!res.ok) throw new Error(`Spotify ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  throw new Error('Spotify のレート制限に達しました。少し時間をおいてください');
}

export function normalizeTrack(t) {
  if (!t?.id || t.is_local) return null;
  const imgs = t.album?.images || [];
  return {
    id: t.id,
    uri: t.uri,
    name: t.name,
    artists: (t.artists || []).map((a) => a.name),
    album: t.album?.name || '',
    image: (imgs[1] || imgs[0])?.url || '',
    year: (t.album?.release_date || '').slice(0, 4),
    url: t.external_urls?.spotify || `https://open.spotify.com/track/${t.id}`,
  };
}

export const getMe = () => api('/me');

export async function getTopTracks(timeRange = 'medium_term', limit = 50) {
  const d = await api('/me/top/tracks', { query: { time_range: timeRange, limit } });
  return (d?.items || []).map(normalizeTrack).filter(Boolean);
}

export async function getSavedTracks(limit = 50, offset = 0) {
  const d = await api('/me/tracks', { query: { limit, offset } });
  return (d?.items || []).map((i) => normalizeTrack(i.track)).filter(Boolean);
}

// お気に入り曲をライブラリ全体からランダムに数ページ取る（毎回同じ曲にならないように）
export async function getSavedTracksRandom(pages = 3) {
  const head = await api('/me/tracks', { query: { limit: 1 } });
  const total = head?.total || 0;
  if (total <= 50) return getSavedTracks(50, 0);
  const offsets = new Set();
  while (offsets.size < Math.min(pages, Math.ceil(total / 50))) {
    offsets.add(Math.floor(Math.random() * Math.max(1, total - 50)));
  }
  const lists = await Promise.all([...offsets].map((o) => getSavedTracks(50, o)));
  return lists.flat();
}

// Personal tier では limit の上限が 10
export async function searchTracks(q, limit = 10, offset = 0) {
  const d = await api('/search', { query: { q, type: 'track', limit: Math.min(limit, 10), offset: Math.min(offset, 990), market: 'from_token' } });
  return (d?.tracks?.items || []).map(normalizeTrack).filter(Boolean);
}

// LLM が挙げた「曲名 + アーティスト」を実在の Spotify トラックに解決
export async function searchTrack(title, artist) {
  const clean = (s) => String(s || '').replace(/["']/g, '').trim();
  const t = clean(title), a = clean(artist);
  if (!t) return null;
  let hits = await searchTracks(a ? `track:${t} artist:${a}` : t, 3);
  if (!hits.length && a) hits = await searchTracks(`${t} ${a}`, 3);
  return hits[0] || null;
}

// 2026年2月以降: POST /me/playlists と /playlists/{id}/items を使う
export function createPlaylist(name, description = '') {
  return api('/me/playlists', {
    method: 'POST',
    body: { name: name.slice(0, 100), description: description.slice(0, 300), public: false },
  });
}

export async function addItems(playlistId, uris) {
  for (let i = 0; i < uris.length; i += 100) {
    await api(`/playlists/${playlistId}/items`, { method: 'POST', body: { uris: uris.slice(i, i + 100) } });
  }
}

// アクティブな Spotify デバイスで再生（Premium 必須・デバイスが無いと 404）
export function play(contextUri) {
  return api('/me/player/play', { method: 'PUT', body: { context_uri: contextUri } });
}
