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

// 進行度で質問の切り口を切り替える（序盤→中盤→シーン別）
export function phaseOf(index, total) {
  const r = index / Math.max(total, 1);
  if (r < 0.27) return 'basic';
  if (r < 0.47) return 'axis';
  return 'scene';
}
