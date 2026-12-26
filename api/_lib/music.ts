// Shared Spotify + listening-history store (Upstash Redis REST).
// Keys:
//   music:plays  ZSET  score = played_at ms, member = JSON {t,id,n,a}  (dedupe: ZADD NX)
//   music:daily  HASH  YYYY-MM-DD (in TZ) -> play count
//   music:sync:since  STRING  ms of earliest live-synced play (export import cutoff)
// `_lib` is underscore-prefixed so Vercel doesn't route it.

export const TZ = 'America/Los_Angeles';
export const PLAYS_KEY = 'music:plays';
export const DAILY_KEY = 'music:daily';
// Earliest play captured by the live sync; the export import only adds plays before this.
export const SINCE_KEY = 'music:sync:since';

export interface Play {
  t: number; // played_at, epoch ms
  id: string; // spotify track id
  n: string; // track name
  a: string; // artist(s)
}

const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export const dayOf = (ms: number) => dayFmt.format(new Date(ms)); // en-CA => YYYY-MM-DD

export async function getAccessToken(): Promise<string> {
  const basic = Buffer.from(
    `${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`
  ).toString('base64');
  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: process.env.SPOTIFY_REFRESH_TOKEN || '',
    }),
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) {
    console.error('Spotify token refresh failed:', response.status, data);
    throw new Error(`token refresh failed: ${data.error ?? response.status}`);
  }
  return data.access_token;
}

type Cmd = (string | number)[];

export async function redisPipeline(cmds: Cmd[]): Promise<unknown[]> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Upstash Redis env missing');
  if (cmds.length === 0) return [];
  const res = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!res.ok) throw new Error(`redis pipeline ${res.status}: ${await res.text()}`);
  const out = (await res.json()) as { result?: unknown; error?: string }[];
  const err = out.find((r) => r.error);
  if (err) throw new Error(`redis: ${err.error}`);
  return out.map((r) => r.result);
}

/** Store plays idempotently; bump daily counts only for plays not seen before. Returns # new. */
export async function recordPlays(plays: Play[], chunk = 500): Promise<number> {
  let added = 0;
  for (let i = 0; i < plays.length; i += chunk) {
    const batch = plays.slice(i, i + chunk);
    const res = await redisPipeline(
      batch.map((p) => ['ZADD', PLAYS_KEY, 'NX', p.t, JSON.stringify(p)])
    );
    const fresh = batch.filter((_, j) => Number(res[j]) === 1);
    const perDay = new Map<string, number>();
    for (const p of fresh) perDay.set(dayOf(p.t), (perDay.get(dayOf(p.t)) ?? 0) + 1);
    await redisPipeline([...perDay].map(([d, c]) => ['HINCRBY', DAILY_KEY, d, c]));
    added += fresh.length;
  }
  return added;
}

/** Pull Spotify's recently-played (max 50, the API's hard cap) and store it. */
export async function syncRecentlyPlayed(token?: string): Promise<{ fetched: number; added: number }> {
  const accessToken = token ?? (await getAccessToken());
  const r = await fetch('https://api.spotify.com/v1/me/player/recently-played?limit=50', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) throw new Error(`recently-played ${r.status}`);
  const data = await r.json();
  const plays: Play[] = (data.items ?? [])
    .filter((it: any) => it?.track?.id)
    .map((it: any) => ({
      t: new Date(it.played_at).getTime(),
      id: it.track.id,
      n: it.track.name,
      a: it.track.artists.map((x: any) => x.name).join(', '),
    }));
  if (plays.length) {
    await redisPipeline([['SET', SINCE_KEY, Math.min(...plays.map((p) => p.t)), 'NX']]);
  }
  return { fetched: plays.length, added: await recordPlays(plays) };
}

export async function getDailyCounts(): Promise<{ date: string; count: number }[]> {
  const [flat] = (await redisPipeline([['HGETALL', DAILY_KEY]])) as string[][];
  const out: { date: string; count: number }[] = [];
  for (let i = 0; i < (flat ?? []).length; i += 2) out.push({ date: flat[i], count: Number(flat[i + 1]) });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
