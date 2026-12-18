// Instagram / Threads のアクセストークンが今使えるかを、実際に /me を呼んで確認する。
// トークンそのものは画面に出さない。
import { getLabToken, graphBase } from './ig-lab-token';

const TOKENS = [
  { label: 'Instagram @motion.imaging', env: 'INSTAGRAM_ACCESS_TOKEN',   base: 'https://graph.instagram.com/v23.0' },
  { label: 'Instagram @jake_images_',   env: 'JAKE_IMAGES_ACCESS_TOKEN', base: 'https://graph.instagram.com/v23.0' },
  // .lab は自動更新後のトークンがRedisにあるため、環境変数ではなく getLabToken() で取る。
  // Facebookログイン方式のトークンでは /me がFacebookユーザーを返すので、Instagramアカウント側を確認する。
  {
    label: 'Instagram @motion.imaging.lab', env: 'IG_LAB_TOKEN',
    resolve: async () => {
      const { token, source, expiresAt } = await getLabToken();
      if (!token) return null;
      const base = graphBase(token);
      const path = base.includes('graph.facebook.com') && process.env.IG_LAB_USER_ID
        ? process.env.IG_LAB_USER_ID
        : 'me';
      const expiry = expiresAt ? `・期限 ${expiresAt.slice(0, 10)}` : '';
      return { token, base, path, note: source === 'redis' ? `自動更新済み${expiry}` : '環境変数の値' };
    },
  },
  { label: 'Threads（ミゴロン用）',      env: 'THREADS_MOTION_TOKEN',     base: 'https://graph.threads.net/v1.0' },
  { label: 'Threads（jake用）',          env: 'THREADS_JAKE_TOKEN',       base: 'https://graph.threads.net/v1.0' },
  { label: 'Threads（スクアド用）',      env: 'THREADS_SUKUADO_TOKEN',    base: 'https://graph.threads.net/v1.0' },
];

async function checkOne({ label, env, base, resolve }) {
  let token = process.env[env];
  let path = 'me';
  let note = '';
  if (resolve) {
    try {
      const r = await resolve();
      if (r) ({ token, base, path, note } = r);
      else token = null;
    } catch (e) {
      return { label, env, valid: null, message: '確認できませんでした: ' + e.message };
    }
  }
  if (!token) return { label, env, valid: false, message: '未設定' };
  try {
    const res = await fetch(`${base}/${path}?fields=username&access_token=${encodeURIComponent(token)}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    const json = await res.json();
    if (json.error) return { label, env, valid: false, message: json.error.message };
    const who = json.username ? '@' + json.username : '有効';
    return { label, env, valid: true, message: note ? `${who}（${note}）` : who };
  } catch (e) {
    return { label, env, valid: null, message: '確認できませんでした: ' + e.message };
  }
}

export function checkAllTokens() {
  return Promise.all(TOKENS.map(checkOne));
}
