// app/api/refresh-lab-token/route.js
// Instagram @motion.imaging.lab の長期トークン（約60日で失効）を自動更新するcron。
// 毎週火曜 3:00 JST に実行し、更新後のトークンをRedisに保存する（lib/ig-lab-token.js）。
// 週1回の更新なので、1〜2回失敗しても期限までに管理画面で気づける。
//
//   ?key=CRON_SECRET : ブラウザから実行する際のクエリ認証（Bearerでも可）
import { recordJobStatus } from '../../../lib/job-status';
import { refreshLabToken } from '../../../lib/ig-lab-token';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request) {
  const url = new URL(request.url);
  const authHeader = request.headers.get('authorization');
  const keyParam = url.searchParams.get('key');
  const authorized =
    authHeader === 'Bearer ' + process.env.CRON_SECRET ||
    (keyParam && keyParam === process.env.CRON_SECRET);
  if (!authorized) return new Response('Unauthorized', { status: 401 });

  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  try {
    const r = await refreshLabToken();
    await recordJobStatus('ig_lab_token', {
      main: { トークン更新: 'ok' },
      note: `次の期限 ${r.expiresAt.slice(0, 10)}（約${r.expiresInDays}日後）`,
    });
    return new Response(JSON.stringify({ ok: true, ...r }, null, 2), { status: 200, headers });
  } catch (e) {
    await recordJobStatus('ig_lab_token', { fatalError: e.message });
    return new Response(JSON.stringify({ ok: false, error: e.message }, null, 2), { status: 500, headers });
  }
}
