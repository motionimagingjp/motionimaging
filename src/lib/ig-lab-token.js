// Instagram @motion.imaging.lab の長期アクセストークンの取得・自動更新。
//
// トークンは2種類のどちらでも動く（先頭の文字で判定する）:
//   IGAA… : Instagramログイン方式（既存の @motion.imaging / @jake_images_ と同じ）
//           → graph.instagram.com、更新は ig_refresh_token（アプリシークレット不要）
//   EAA…  : Facebookログイン方式（instagram_basic / instagram_content_publish / pages_show_list）
//           → graph.facebook.com、更新は fb_exchange_token（META_APP_ID / META_APP_SECRET が必要）
//
// Vercelの環境変数は関数から書き換えられないため、更新後のトークンはRedis
// （ig_lab_token）に保存し、以後はそちらを使う。環境変数 IG_LAB_TOKEN を手で
// 新しい値に差し替えた場合は、それを検知して環境変数の値を優先する。
// トークンの値はログ・レスポンス・管理画面に出さない。
import { createHash } from 'node:crypto';
import { Redis } from '@upstash/redis';

export const IG_API_VERSION = 'v23.0';
const REDIS_KEY = 'ig_lab_token';

const redis = process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN
  ? new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN })
  : null;

const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

export function tokenKind(token) {
  return String(token || '').startsWith('IG') ? 'instagram' : 'facebook';
}

export function graphBase(token) {
  return tokenKind(token) === 'instagram'
    ? `https://graph.instagram.com/${IG_API_VERSION}`
    : `https://graph.facebook.com/${IG_API_VERSION}`;
}

// 今使うべきトークンを返す。{ token, source: 'redis' | 'env', expiresAt }
export async function getLabToken() {
  const envToken = process.env.IG_LAB_TOKEN || null;
  if (redis) {
    try {
      const saved = await redis.get(REDIS_KEY);
      const rec = typeof saved === 'string' ? JSON.parse(saved) : saved;
      // 保存時の元トークン（環境変数）と今の環境変数が同じときだけ、更新済みのトークンを使う
      if (rec && rec.token && (!envToken || rec.sourceHash === hash(envToken))) {
        return { token: rec.token, source: 'redis', expiresAt: rec.expiresAt || null };
      }
    } catch (e) {
      console.error('ig_lab_token read failed:', e.message);
    }
  }
  return { token: envToken, source: 'env', expiresAt: null };
}

// 長期トークンを更新してRedisに保存する。戻り値に新しいトークン自体は含めない。
export async function refreshLabToken() {
  const envToken = process.env.IG_LAB_TOKEN;
  if (!envToken) throw new Error('IG_LAB_TOKEN が未設定です');
  if (!redis) throw new Error('KV_REST_API_URL / KV_REST_API_TOKEN が未設定のため、更新後のトークンを保存できません');

  const { token: current, source } = await getLabToken();
  const kind = tokenKind(current);
  let url;
  if (kind === 'instagram') {
    url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token`
      + `&access_token=${encodeURIComponent(current)}`;
  } else {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      throw new Error('Facebookログイン方式のトークンの更新には META_APP_ID と META_APP_SECRET が必要です');
    }
    url = `https://graph.facebook.com/${IG_API_VERSION}/oauth/access_token?grant_type=fb_exchange_token`
      + `&client_id=${encodeURIComponent(appId)}&client_secret=${encodeURIComponent(appSecret)}`
      + `&fb_exchange_token=${encodeURIComponent(current)}`;
  }

  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error || !json.access_token) {
    const e = json.error || {};
    throw new Error(`更新失敗: ${e.message || `HTTP ${res.status}`}`
      + (e.code ? ` (code=${e.code}${e.error_subcode ? `, subcode=${e.error_subcode}` : ''})` : ''));
  }

  const expiresIn = Number(json.expires_in) || 60 * 86400; // 秒。返らない場合は60日とみなす
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  await redis.set(REDIS_KEY, {
    token: json.access_token,
    sourceHash: hash(envToken),
    kind,
    refreshedAt: new Date().toISOString(),
    expiresAt,
  });
  return { kind, previousSource: source, expiresAt, expiresInDays: Math.round(expiresIn / 86400) };
}
