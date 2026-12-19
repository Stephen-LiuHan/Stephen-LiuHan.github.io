// Spotify OAuth 2.0 Authorization Code + PKCE（クライアントシークレット不要）
import { loadSettings, SCOPES, redirectUri } from './config.js';

const TOKEN_KEY = 'sp_token';
const VERIFIER_KEY = 'pkce_verifier';
const STATE_KEY = 'pkce_state';

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function randomString(len = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(len)), (x) => chars[x % chars.length]).join('');
}

const sha256 = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));

export async function login() {
  const { clientId } = loadSettings();
  if (!clientId) throw new Error('Client ID が未設定です（⚙ から設定）');
  const verifier = randomString(64);
  const state = randomString(16);
  localStorage.setItem(VERIFIER_KEY, verifier);
  localStorage.setItem(STATE_KEY, state);

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    scope: SCOPES.join(' '),
    code_challenge_method: 'S256',
    code_challenge: b64url(await sha256(verifier)),
    redirect_uri: redirectUri(),
    state,
  });
  location.assign(`https://accounts.spotify.com/authorize?${params}`);
}

// リダイレクトで戻ってきたときに code をトークンへ交換
export async function handleCallback() {
  const p = new URLSearchParams(location.search);
  const code = p.get('code');
  const err = p.get('error');
  if (!code && !err) return false;
  history.replaceState(null, '', redirectUri());

  if (err) throw new Error(`Spotify 認可エラー: ${err}`);
  if (p.get('state') !== localStorage.getItem(STATE_KEY)) throw new Error('state が一致しません。もう一度ログインしてください');

  const data = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    code_verifier: localStorage.getItem(VERIFIER_KEY),
  });
  localStorage.removeItem(VERIFIER_KEY);
  localStorage.removeItem(STATE_KEY);
  saveToken(data);
  return true;
}

async function tokenRequest(params) {
  const { clientId } = loadSettings();
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`トークン取得失敗: ${data.error_description || data.error || res.status}`);
  return data;
}

function saveToken(d, prevRefresh) {
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    access_token: d.access_token,
    refresh_token: d.refresh_token || prevRefresh, // ローテーションされたら新しい方を保存
    expires_at: Date.now() + d.expires_in * 1000,
  }));
}

function readToken() {
  try { return JSON.parse(localStorage.getItem(TOKEN_KEY)); } catch { return null; }
}

export const isLoggedIn = () => !!readToken()?.access_token;

let refreshing = null;
export async function getAccessToken() {
  const t = readToken();
  if (!t) return null;
  if (Date.now() < t.expires_at - 60_000) return t.access_token;
  if (!t.refresh_token) { logout(); return null; }

  // 同時リクエストで二重リフレッシュしないよう共有
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token })
    .then((d) => { saveToken(d, t.refresh_token); return d.access_token; })
    .catch(() => { logout(); return null; }) // リフレッシュトークン失効 → 再ログイン
    .finally(() => { refreshing = null; });
  return refreshing;
}

export function logout() {
  localStorage.removeItem(TOKEN_KEY);
}
