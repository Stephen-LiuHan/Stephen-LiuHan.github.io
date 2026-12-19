// 設定値（ブラウザの localStorage に保存。画面右上の ⚙ から編集できます）

export const SCOPES = [
  'user-top-read',              // よく聴く曲（候補プール）
  'user-library-read',          // お気に入り曲（候補プール）
  'playlist-modify-private',    // 非公開プレイリスト作成・曲追加
  'playlist-modify-public',
  'user-read-playback-state',   // 再生デバイス確認
  'user-modify-playback-state', // 作ったプレイリストを再生
];

const DEFAULTS = {
  clientId: '88f990067d784e489504f2c5adbbaa23',                   // Spotify Developer Dashboard の Client ID
  geminiKey: '',                    // 空なら LLM なし（ルールベース）で動作
  geminiModel: 'gemini-3.8-flash',  // 使えない場合は AI Studio で確認して変更
  proxyUrl: '',                     // 任意: worker/ の Gemini プロキシ URL（キーをブラウザに置かない場合）
  proxyToken: '',                   // 任意: プロキシ用の合言葉
  totalCards: 30,                   // 1セッションのカード枚数
};

export function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('settings') || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s) {
  localStorage.setItem('settings', JSON.stringify(s));
}

// Dashboard に登録した Redirect URI と完全一致させる必要があります
// 例: http://127.0.0.1:5173/
export function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}
