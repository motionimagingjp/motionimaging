// app/api/scad-cleanup/route.js
// 旧スクアド（婚活）Xアカウントの過去投稿を全削除する一時的なcron
// ============================================================
// - 1回目：自分のタイムラインを読み、投稿IDをRedisの削除キューに積む
// - 毎回：キューから最大 SCAD_CLEANUP_PER_RUN 本（既定15）を削除
//   （X APIの削除回数制限に合わせて、毎日少しずつ消す）
// - キューが空になったらタイムラインを読み直し、残りが無ければ完了フラグ
// - レート制限（429）に当たったら、その回は止めて次回に回す
// - 削除済みのIDは消えるだけなので、何度実行しても安全
// - ?key= / ?dry=1（キューの状況だけ表示）/ ?report=1
// 完了したら、このルートと vercel.json の登録は消してよい。
// ============================================================
import { TwitterApi } from 'twitter-api-v2';
import { Redis } from '@upstash/redis';
import { recordJobStatus } from '../../../lib/job-status';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const QUEUE = 'scad_cleanup_queue';
const DONE = 'scad_cleanup_done';
const DELETED = 'scad_cleanup_deleted_count';
const REPORT = 'scad_cleanup_report';
const PER_RUN = Number(process.env.SCAD_CLEANUP_PER_RUN || 15);

const redis = new Redis({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
});

function isRateLimit(err) {
  return err && (err.code === 429 || /429|Too Many/i.test(err.message || ''));
}

// これより前の投稿だけ消す（NISA転用後の投稿は守る）
const CUTOFF = new Date(process.env.SCAD_CLEANUP_CUTOFF || '2026-12-10T00:00:00Z').getTime();
const isOld = (t) => !t.created_at || new Date(t.created_at).getTime() < CUTOFF;

async function collectIds(xClient) {
  const me = await xClient.v2.me();
  const ids = [];
  const timeline = await xClient.v2.userTimeline(me.data.id, { max_results: 100, 'tweet.fields': ['created_at'] });
  for (const t of timeline.tweets) if (isOld(t)) ids.push(t.id);
  let page = timeline;
  while (!page.done && ids.length < 3200) {
    try {
      page = await page.next();
      for (const t of page.tweets) if (isOld(t)) ids.push(t.id);
    } catch (e) {
      if (isRateLimit(e)) break; // 取れた分だけで進める
      throw e;
    }
  }
  return { userId: me.data.id, username: me.data.username, ids: [...new Set(ids)] };
}

export async function GET(request) {
  const url = new URL(request.url);
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj, null, 2), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });

  const authHeader = request.headers.get('authorization');
  const keyParam = url.searchParams.get('key');
  const authorized =
    authHeader === 'Bearer ' + process.env.CRON_SECRET ||
    (keyParam && keyParam === process.env.CRON_SECRET);
  if (!authorized) return new Response('Unauthorized', { status: 401 });

  const [done, queued, deleted, rep] = await Promise.all([
    redis.get(DONE), redis.llen(QUEUE), redis.get(DELETED), redis.get(REPORT),
  ]);
  if (url.searchParams.get('report') === '1' || url.searchParams.get('dry') === '1') {
    return json({ done: !!done, queued, deleted: Number(deleted || 0), lastReport: rep });
  }
  if (done) return json({ result: 'skipped', reason: '削除完了済み', deleted: Number(deleted || 0) });

  const xClient = new TwitterApi({
    appKey: process.env.SCAD_X_API_KEY,
    appSecret: process.env.SCAD_X_API_SECRET,
    accessToken: process.env.SCAD_X_ACCESS_TOKEN,
    accessSecret: process.env.SCAD_X_ACCESS_SECRET,
  });

  const report = { at: new Date().toISOString(), collected: null, deletedThisRun: 0, stoppedBy: null };

  try {
    // キューが空なら読み直す（初回、または全部消し終えた後の確認）
    if (!queued) {
      const { ids, username } = await collectIds(xClient);
      report.collected = ids.length;
      report.account = username;
      if (ids.length === 0) {
        await redis.set(DONE, new Date().toISOString());
        await redis.set(REPORT, { ...report, result: '完了（残りの投稿なし）' });
        await recordJobStatus('scad_cleanup', { main: { X: 'ok' }, note: '削除完了' });
        return json({ result: '完了', deleted: Number(deleted || 0) });
      }
      await redis.rpush(QUEUE, ...ids);
    }

    for (let i = 0; i < PER_RUN; i++) {
      const id = await redis.lpop(QUEUE);
      if (!id) break;
      try {
        await xClient.v2.deleteTweet(String(id));
        report.deletedThisRun++;
        await redis.incr(DELETED);
      } catch (e) {
        if (isRateLimit(e)) {
          await redis.lpush(QUEUE, id); // 戻して次回に
          report.stoppedBy = 'レート制限（次回続き）';
          break;
        }
        const code = e && (e.code || (e.data && e.data.status));
        if (code === 404) continue; // 既に消えている投稿は捨てる
        // それ以外（認証・権限・課金など）は消さずに戻して止める。キューを空振りで減らさない
        await redis.lpush(QUEUE, id);
        const detail = e && e.data ? JSON.stringify(e.data).slice(0, 300) : '';
        report.stoppedBy = 'Xエラー: ' + (e.message || String(e)) + (detail ? ' | ' + detail : '');
        console.error('[scad-cleanup] 削除失敗', id, report.stoppedBy);
        break;
      }
    }

    const left = await redis.llen(QUEUE);
    await redis.set(REPORT, { ...report, left });
    await recordJobStatus('scad_cleanup', {
      main: { X: 'ok' },
      note: `今回${report.deletedThisRun}件削除・残り${left}件`,
    });
    return json({ result: 'ok', ...report, left });
  } catch (e) {
    const detail = e && e.data ? JSON.stringify(e.data).slice(0, 300) : '';
    const msg = (e.message || String(e)) + (detail ? ' | ' + detail : '');
    await redis.set(REPORT, { ...report, error: msg });
    console.error('[scad-cleanup] fatal', msg);
    await recordJobStatus('scad_cleanup', { fatalError: msg });
    return json({ error: msg, ...report }, 500);
  }
}
