// src/app/api/_lib/migoron-format.js
// ============================================================
// ミゴロン各指数の投稿文フォーマット（改善指示書P5）。
//   ・1行目は結論型のフック（例:「12月19日早朝、竹田城跡で雲海が出そう☁️」）
//   ・「今朝」「明日の朝」は使わない（投稿を見た時間で意味が変わるため。2026-12-18 Jake指示）。
//     日付が分かる時は「12月19日早朝」、無い時は「早朝」と書く
//   ・「%」が何の数字か伝わるよう、見出しに「出現期待度」などの語を付ける
// フックは算出済みスコアからコードで決める（Geminiは使わない。数値や
// 結論が指数とずれる事故を防ぐため）。
// 文字数チェック（Xの重み付き280）は各routeのweightedLength/clipWeightedで行う。
// ============================================================

// 「竹田城跡（兵庫）」→「竹田城跡」
export function shortSpotName(name) {
  return String(name).replace(/[（(].*$/, '').trim();
}

// 見出し行の「％が何を表すか」の語
export const SCORE_LABELS = {
  star: '出現期待度',
  cloud: '出現期待度',
  fuji: '見え期待度',
  flower: '見頃期待度',
};

// 45〜69%の「どちらとも言えない」帯は、メモが「期待薄」などになりうるため、
// 「狙い目」のように強く勧める言い方は避け、相対的な言い方にする。
const GOOD = 70;
const FAIR = 45;

// kind: 'star' | 'cloud' | 'fuji' | 'flower'
// ranked: スコア降順のスポット配列（先頭が最有力。flowerはflowerType/emojiを持つ）
export function buildHook(kind, ranked, dayLabel = '') {
  const dawn = dayLabel ? `${dayLabel}早朝` : '早朝';
  const top = ranked[0];
  const name = shortSpotName(top.name);
  const best = top.score;

  if (kind === 'star') {
    if (best >= GOOD) return `今夜は${name}で星がよく見えそう✨`;
    if (best >= FAIR) return `今夜は${name}が一番見やすそう✨`;
    return '今夜の星空観測は厳しそう…';
  }
  if (kind === 'cloud') {
    if (best >= GOOD) return `${dawn}、${name}で雲海が出そう☁️`;
    if (best >= FAIR) return `${dawn}、${name}で雲海に会えるかも☁️`;
    return `${dawn}の雲海は期待薄…`;
  }
  if (kind === 'fuji') {
    if (best >= GOOD) return `${dawn}、${name}で富士山がくっきり🗻`;
    if (best >= FAIR) return `${dawn}は${name}が一番見やすそう🗻`;
    return `${dawn}の富士山は雲に隠れそう…`;
  }
  if (kind === 'flower') {
    const flower = top.flowerType || '花';
    const emoji = top.emoji || '🌸';
    if (best >= GOOD) return `今日は${name}で${flower}が見頃${emoji}`;
    if (best >= FAIR) return `今日は${name}の${flower}を楽しめそう${emoji}`;
    return `今日は${flower}の撮影は天気が微妙…`;
  }
  throw new Error('unknown kind: ' + kind);
}
