// app/api/post-nisa-youtube/route.js
// さきの朝7時NISAニュース：YouTubeの新着ショートを X に紹介投稿する
// ============================================================
// 投稿先：旧スクアドのXアカウント（NISA用に転用）。環境変数は SCAD_X_* をそのまま使う。
// 仕組み：
//  - YouTubeの公開RSS（APIキー不要）から新着動画を取得
//  - 直近3日以内に公開され、まだXに紹介していない動画のうち一番新しい1本を投稿
//  - 1回の実行で最大1本。投稿成功後にRedisの「紹介済み」に記録
//  - 1日3回（7:15 / 9:15 / 12:15 JST）走るので、公開が遅れた日も拾える
//  - ?key= / ?dry=1 / ?report=1 / ?video=<ID>（指定動画を強制投稿）
// ============================================================
import { TwitterApi } from 'twitter-api-v2';
import { Redis } from '@upstash/redis';
import { recordJobStatus } from '../../../lib/job-status';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const CHANNEL_ID = process.env.NISA_YOUTUBE_CHANNEL_ID || 'UCNBmtAI0UJoNmUFghrZAaGg';
const FEED_URL = 'https://www.youtube.com/feeds/videos.xml?channel_id=' + CHANNEL_ID;
const WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const X_LIMIT = 280;

const POSTED_SET = 'nisa_youtube_posted';   // 紹介済みvideoIdの集合
const REPORT_KEY = 'nisa_youtube_report';
const LOCK_PREFIX = 'nisa_youtube_lock:';   // 同時実行で二重投稿しないためのロック

const redis = new Redis({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
});

const HASHTAGS = '#NISA #日本株 #米国株 #資産形成';
const LEADS = [
  '毎朝7時、米国株から今日の日本株をチェック📈',
  '朝の1分で、ゆうべの米国市場をおさらい📈',
  '今日の日経平均、どう動く？さきが解説します📈',
];

// Xの重み付き文字数（他ルートと同一実装）
function weightedLength(text) {
  const urlRegex = /https?:\/\/[^\s]+/g;
  const urls = text.match(urlRegex) || [];
  const stripped = text.replace(urlRegex, '');
  let total = urls.length * 23;
  for (const ch of stripped) {
    const cp = ch.codePointAt(0);
    const isWeight1 =
      (cp >= 0x0000 && cp <= 0x10ff) ||
      (cp >= 0x2000 && cp <= 0x200d) ||
      (cp >= 0x2010 && cp <= 0x201f) ||
      (cp >= 0x2032 && cp <= 0x2037);
    total += isWeight1 ? 1 : 2;
  }
  return total;
}

function clipWeighted(text, max) {
  let out = '';
  for (const ch of text) {
    if (weightedLength(out + ch + '…') > max) return out + '…';
    out += ch;
  }
  return out;
}

function decodeXml(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function fetchFeed() {
  const res = await fetch(FEED_URL, { cache: 'no-store' });
  if (!res.ok) throw new Error('YouTube RSS ' + res.status);
  const xml = await res.text();
  const entries = xml.split('<entry>').slice(1);
  return entries.map((e) => {
    const id = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1];
    const title = decodeXml((e.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
    const published = (e.match(/<published>([^<]+)<\/published>/) || [])[1];
    return { id, title, published };
  }).filter((v) => v.id);
}

function buildText(video, leadIndex) {
  const link = 'https://youtube.com/shorts/' + video.id;
  const lead = LEADS[leadIndex % LEADS.length];
  const tail = '\n\n' + lead + '\n' + HASHTAGS + '\n' + link;
  const titleMax = X_LIMIT - weightedLength(tail) - 2;
  const title = weightedLength(video.title) > titleMax ? clipWeighted(video.title, titleMax) : video.title;
  return title + tail;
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

  if (url.searchParams.get('report') === '1') {
    const [rep, posted] = await Promise.all([redis.get(REPORT_KEY), redis.smembers(POSTED_SET)]);
    return json({ lastReport: rep, postedCount: posted.length, posted });
  }

  const dry = url.searchParams.get('dry') === '1';
  const forcedId = url.searchParams.get('video');

  try {
    const feed = await fetchFeed();
    const now = Date.now();

    let target = null;
    if (forcedId) {
      target = feed.find((v) => v.id === forcedId) || { id: forcedId, title: 'さきの朝7時NISAニュース' };
    } else {
      const recent = feed
        .filter((v) => v.published && now - new Date(v.published).getTime() <= WINDOW_MS)
        .sort((a, b) => new Date(b.published) - new Date(a.published)); // 新しい順：当日の動画を最優先
      for (const v of recent) {
        const done = await redis.sismember(POSTED_SET, v.id);
        if (!done) { target = v; break; }
      }
    }

    if (!target) {
      return json({ result: 'skipped', reason: '新しい未紹介の動画なし', feedCount: feed.length });
    }

    const count = await redis.scard(POSTED_SET);
    const text = buildText(target, count);
    const w = weightedLength(text);

    if (dry) return json({ dry: true, video: target, text, weighted: w });

    const lock = await redis.set(LOCK_PREFIX + target.id, '1', { nx: true, ex: 600 });
    if (!lock) return json({ result: 'skipped', reason: '別の実行が投稿中', video: target.id });

    const xClient = new TwitterApi({
      appKey: process.env.SCAD_X_API_KEY,
      appSecret: process.env.SCAD_X_API_SECRET,
      accessToken: process.env.SCAD_X_ACCESS_TOKEN,
      accessSecret: process.env.SCAD_X_ACCESS_SECRET,
    });

    let tweetId = null;
    let lastErr = null;
    for (let i = 1; i <= 3 && !tweetId; i++) {
      try {
        const res = await xClient.v2.tweet(text);
        tweetId = res && res.data ? res.data.id : null;
      } catch (err) {
        lastErr = err;
        const msg = (err && err.message) || '';
        if (/duplicate/i.test(msg) || (err && err.code === 403)) break;
        await new Promise((r) => setTimeout(r, 1500 * i));
      }
    }

    if (!tweetId) {
      await redis.del(LOCK_PREFIX + target.id);
      const detail = lastErr && lastErr.data ? JSON.stringify(lastErr.data).slice(0, 300) : '';
      const errMsg = 'error: ' + (lastErr ? lastErr.message : 'unknown') + (detail ? ' | ' + detail : '');
      await redis.set(REPORT_KEY, { at: new Date().toISOString(), video: target.id, result: errMsg, weighted: w });
      console.error('[nisa-youtube] X投稿失敗', target.id, errMsg);
      await recordJobStatus('nisa_youtube', { main: { X: errMsg } });
      return json({ result: errMsg, video: target, text }, 500);
    }

    await redis.sadd(POSTED_SET, target.id);
    await redis.set(REPORT_KEY, { at: new Date().toISOString(), video: target.id, tweetId, weighted: w });
    await recordJobStatus('nisa_youtube', { main: { X: 'ok' }, note: target.title });
    console.log('[nisa-youtube] ok', target.id, tweetId);
    return json({ result: 'ok', tweetId, video: target, text, weighted: w });
  } catch (e) {
    console.error('[nisa-youtube] fatal', e && e.message);
    await recordJobStatus('nisa_youtube', { fatalError: e.message });
    return json({ error: e.message }, 500);
  }
}
