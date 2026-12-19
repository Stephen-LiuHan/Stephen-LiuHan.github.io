// 質問の切り口とテーマ定義（ここを編集すればテーマや問いかけを増やせます）

export const THEMES = [
  { id: 'karaoke', emoji: '🎤', label: 'カラオケ',
    singleQ: ['カラオケで歌いたい？', 'みんなの前で歌えそう？'],
    pairQ: ['カラオケで歌いたいのはどっち？', '十八番にしたいのはどっち？'] },
  { id: 'drive', emoji: '🚗', label: 'ドライブ',
    singleQ: ['車で運転している時に聞きたい？', '夜の高速で流したい？'],
    pairQ: ['車で運転している時に聞きたいのは？', '海沿いを走るならどっち？'] },
  { id: 'focus', emoji: '💻', label: '作業・集中',
    singleQ: ['作業中のBGMにしたい？', '集中したい時に流せる？'],
    pairQ: ['作業に集中したい時に流すなら？'] },
  { id: 'morning', emoji: '☀️', label: '朝',
    singleQ: ['朝の支度中に聞きたい？', '通勤・通学で聴きたい？'],
    pairQ: ['朝イチで聴くならどっち？'] },
  { id: 'night', emoji: '🌙', label: '夜・リラックス',
    singleQ: ['寝る前にゆっくり聞きたい？', 'お風呂上がりに流したい？'],
    pairQ: ['夜ひとりで浸るならどっち？'] },
  { id: 'workout', emoji: '🏃', label: 'ワークアウト',
    singleQ: ['ランニング中に聞きたい？', '筋トレのお供にしたい？'],
    pairQ: ['運動中にテンションが上がるのは？'] },
];

// 中盤：雰囲気の軸。hints は最終分類時にどのテーマの手がかりにするか
export const AXES = [
  { id: 'energy', q: 'テンションが上がるのはどっち？', hints: ['workout', 'karaoke', 'drive'] },
  { id: 'calm', q: 'しっとり浸れるのはどっち？', hints: ['night', 'focus'] },
  { id: 'sing', q: '思わず口ずさみたくなるのは？', hints: ['karaoke', 'drive'] },
  { id: 'bgm', q: 'BGMとして流しっぱなしにできるのは？', hints: ['focus', 'morning'] },
  { id: 'fresh', q: '気分が明るくなるのはどっち？', hints: ['morning', 'drive'] },
];

// 序盤：シンプルな好み確認
export const BASIC_QUESTIONS = {
  pair: ['どっちが好き？', '今聴くならどっち？', 'どっちがしっくりくる？'],
  single: ['この曲、好き？', 'もっと聴きたい？'],
};

export const PHASE_LABEL = { basic: '好み確認', axis: '雰囲気', scene: 'シーン別' };

// 探索カード：ライブラリにない曲を「こういう曲好き？」と聞く
export const DISCOVER_QUESTIONS = ['こういう曲好き？', 'この雰囲気、アリ？', '初めて聴くかも。好き？', 'こんなのはどう？'];

// q は Spotify 検索の genre: フィルタに使う英語名、label は画面表示
export const DISCOVER_GENRES = [
  { q: 'city pop', label: 'シティポップ' },
  { q: 'shibuya-kei', label: '渋谷系' },
  { q: 'j-rock', label: '邦ロック' },
  { q: 'anime', label: 'アニソン' },
  { q: 'vocaloid', label: 'ボカロ' },
  { q: 'k-pop', label: 'K-POP' },
  { q: 'j-idol', label: 'アイドル' },
  { q: 'lo-fi', label: 'Lo-Fi' },
  { q: 'neo soul', label: 'ネオソウル' },
  { q: 'r&b', label: 'R&B' },
  { q: 'hip hop', label: 'ヒップホップ' },
  { q: 'funk', label: 'ファンク' },
  { q: 'jazz', label: 'ジャズ' },
  { q: 'bossa nova', label: 'ボサノバ' },
  { q: 'indie folk', label: 'インディーフォーク' },
  { q: 'shoegaze', label: 'シューゲイザー' },
  { q: 'math rock', label: 'マスロック' },
  { q: 'edm', label: 'EDM' },
  { q: 'house', label: 'ハウス' },
  { q: 'synthwave', label: 'シンセウェイヴ' },
  { q: 'classical', label: 'クラシック' },
  { q: 'soundtrack', label: 'サントラ' },
];

// 5枚目以降、4枚に1枚を探索カードにする
export function isDiscoverSlot(index) {
  return index >= 4 && index % 4 === 3;
}

// 進行度で質問の切り口を切り替える（序盤→中盤→シーン別）
export function phaseOf(index, total) {
  const r = index / Math.max(total, 1);
  if (r < 0.27) return 'basic';
  if (r < 0.47) return 'axis';
  return 'scene';
}
