// app/api/post-lab-reel/route.js
// Instagram @motion.imaging.lab にリールを投稿する（POST）。cronではなく、外部から呼び出して使う。
//
// 認証: ヘッダー x-post-secret が環境変数 POST_SECRET と一致する時だけ動く。
// 入力(JSON): video_url（公開mp4のURL、必須）, caption（任意）, cover_url（任意）
//            container_id（任意）: 前回タイムアウトしたコンテナの続きから公開する時に指定
// 処理:
//   1. /{ig-user-id}/media に media_type=REELS, video_url, caption, cover_url, share_to_feed=true
//   2. status_code が FINISHED になるまで10秒おきに確認（最大5分。ただしVercelの実行時間
//      上限300秒に収めるため、この関数内では約4分半で打ち切り、container_id を返す）
//   3. /{ig-user-id}/media_publish で公開し、パーマリンクを取得
// 返り値: { ok, media_id, permalink } / 失敗時 { ok:false, stage, error, container_id? }
import { timingSafeEqual, createHash } from 'node:crypto';
import { Redis } from '@upstash/redis';
import { getLabToken, graphBase } from '../../../lib/ig-lab-token';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const POLL_INTERVAL_MS = 10_000;
const POLL_LIMIT_MS = 5 * 60_000;      // 仕様上の上限（5分）
const FUNCTION_BUDGET_MS = 270_000;    // この関数内で待てる上限（maxDuration 300秒の手前）
const MAX_CAPTION = 2200;              // Instagramのキャプション上限

const redis = process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN
  ? new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN })
  : null;

const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

// 長さが違っても時間差が出ないよう、ハッシュ同士を比べる
function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function isHttpsUrl(v) {
  try { return new URL(v).protocol === 'https:'; } catch { return false; }
}

class StageError extends Error {
  constructor(stage, message, meta = {}) {
    super(message);
    this.stage = stage;
    this.meta = meta;
  }
}

// Graph APIを呼ぶ。トークンはURLではなく本文（POST）で送り、エラー時もトークンを含めない
async function graph(stage, base, path, { method = 'GET', params = {}, token }) {
  const body = new URLSearchParams({ ...params, access_token: token });
  const url = method === 'GET' ? `${base}/${path}?${body}` : `${base}/${path}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: method === 'GET' ? undefined : body,
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new StageError(stage, `Meta APIに接続できません: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new StageError(stage, e.error_user_msg || e.message || `HTTP ${res.status}`, {
      code: e.code, subcode: e.error_subcode, type: e.type, fbtrace_id: e.fbtrace_id,
    });
  }
  return data;
}

async function waitUntilFinished(base, containerId, token, startedAt) {
  const deadline = Math.min(startedAt + POLL_LIMIT_MS, startedAt + FUNCTION_BUDGET_MS);
  let last = 'UNKNOWN';
  for (;;) {
    const s = await graph('status', base, containerId, { params: { fields: 'status_code,status' }, token });
    last = s.status_code || 'UNKNOWN';
    if (last === 'FINISHED') return;
    if (last === 'ERROR' || last === 'EXPIRED') {
      throw new StageError('status', `動画の処理に失敗しました: status_code=${last} ${String(s.status || '').slice(0, 300)}`);
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) {
      throw new StageError('timeout',
        `動画の処理が時間内に終わりませんでした（最終status_code=${last}）。少し待ってから container_id を付けて再実行すると、続きから公開できます。`,
        { last_status: last });
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

async function saveReport(report) {
  if (!redis) return;
  try { await redis.set('last_lab_reel_report', JSON.stringify(report), { ex: 30 * 86400 }); } catch {}
}

export async function POST(request) {
  if (!secretMatches(request.headers.get('x-post-secret'), process.env.POST_SECRET)) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const startedAt = Date.now();
  let input;
  try {
    input = await request.json();
  } catch {
    return json({ ok: false, stage: 'input', error: { message: 'JSONの本文を送ってください' } }, 400);
  }
  const videoUrl = typeof input.video_url === 'string' ? input.video_url.trim() : '';
  const caption = typeof input.caption === 'string' ? input.caption : '';
  const coverUrl = typeof input.cover_url === 'string' ? input.cover_url.trim() : '';
  const resumeId = typeof input.container_id === 'string' ? input.container_id.trim() : '';

  if (!resumeId && !isHttpsUrl(videoUrl)) {
    return json({ ok: false, stage: 'input', error: { message: 'video_url に公開されているmp4のhttps URLを指定してください' } }, 400);
  }
  if (coverUrl && !isHttpsUrl(coverUrl)) {
    return json({ ok: false, stage: 'input', error: { message: 'cover_url はhttps URLで指定してください' } }, 400);
  }
  if ([...caption].length > MAX_CAPTION) {
    return json({ ok: false, stage: 'input', error: { message: `caption は${MAX_CAPTION}文字以内にしてください` } }, 400);
  }
  if (resumeId && !/^\d+$/.test(resumeId)) {
    return json({ ok: false, stage: 'input', error: { message: 'container_id の形式が正しくありません' } }, 400);
  }

  const userId = process.env.IG_LAB_USER_ID;
  const { token, source } = await getLabToken();
  if (!userId || !token) {
    return json({ ok: false, stage: 'config', error: { message: 'IG_LAB_USER_ID / IG_LAB_TOKEN が未設定です' } }, 500);
  }
  const base = graphBase(token);

  let containerId = resumeId || null;
  const report = { startedAt: new Date(startedAt).toISOString(), tokenSource: source, resumed: !!resumeId };
  try {
    if (!containerId) {
      const params = { media_type: 'REELS', video_url: videoUrl, share_to_feed: 'true' };
      if (caption) params.caption = caption;
      if (coverUrl) params.cover_url = coverUrl;
      const created = await graph('create', base, `${userId}/media`, { method: 'POST', params, token });
      containerId = created.id;
    }

    await waitUntilFinished(base, containerId, token, startedAt);

    const published = await graph('publish', base, `${userId}/media_publish`, {
      method: 'POST', params: { creation_id: containerId }, token,
    });
    const mediaId = published.id;

    // パーマリンクは公開直後に取れないことがあるので、取れなくても投稿自体は成功扱い
    let permalink = null;
    try {
      const m = await graph('permalink', base, mediaId, { params: { fields: 'permalink' }, token });
      permalink = m.permalink || null;
    } catch (e) {
      report.permalinkError = e.message;
    }

    const result = {
      ok: true, media_id: mediaId, permalink, container_id: containerId,
      waited_sec: Math.round((Date.now() - startedAt) / 1000),
    };
    await saveReport({ ...report, ...result, finishedAt: new Date().toISOString() });
    return json(result);
  } catch (e) {
    const stage = e.stage || 'unknown';
    const result = {
      ok: false,
      stage,
      error: { message: e.message, ...(e.meta || {}) },
      ...(containerId ? { container_id: containerId } : {}),
      waited_sec: Math.round((Date.now() - startedAt) / 1000),
    };
    await saveReport({ ...report, ...result, finishedAt: new Date().toISOString() });
    // タイムアウトは「まだ処理中」なので 202、入力やMeta側の拒否は 502
    return json(result, stage === 'timeout' ? 202 : 502);
  }
}
