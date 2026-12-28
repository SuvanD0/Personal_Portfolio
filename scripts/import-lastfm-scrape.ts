// Import the JSON produced by scripts/lastfm-scrape.browser.js into the music store.
// Usage:
//   vercel env pull --environment=production /tmp/prod.env
//   npx tsx --env-file=/tmp/prod.env scripts/import-lastfm-scrape.ts ~/Downloads/lastfm-scrobbles.json [--dry]
// - Scraped timestamps are wall-clock in SRC_TZ (the zone Last.fm rendered; verified
//   America/New_York on 2026-12-28 by matching against Spotify plays), minute precision,
//   scrobble = play START.
// - Only plays before music:sync:since are imported (live Spotify sync owns later plays).
// - Exact (ts, track, artist) dupes are dropped: pages shift while scraping, so
//   boundary rows can repeat. Safe to re-run (ZADD NX).
import { readFileSync } from 'node:fs';
import { recordPlays, redisPipeline, SINCE_KEY, dayOf, type Play } from '../api/_lib/music.js';

const SRC_TZ = process.env.LASTFM_SCRAPE_TZ ?? 'America/New_York';
const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

// Offset (ms) of `tz` at instant `utcMs`.
function tzOffset(utcMs: number, tz: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value])
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - utcMs;
}

// "Monday 28 Dec 2026, 2:19pm" (wall time in tz) -> epoch ms
export function parseLastfmTs(s: string, tz = SRC_TZ): number {
  const m = s.match(/(\d{1,2}) (\w{3}) (\d{4}), (\d{1,2}):(\d{2})(am|pm)/i);
  if (!m) throw new Error(`bad timestamp: ${s}`);
  let h = Number(m[4]) % 12;
  if (m[6].toLowerCase() === 'pm') h += 12;
  const wall = Date.UTC(+m[3], MONTHS[m[2]], +m[1], h, +m[5]);
  let t = wall - tzOffset(wall, tz);
  t = wall - tzOffset(t, tz); // second pass fixes DST edges
  return t;
}

async function main() {
  const file = process.argv[2];
  const dry = process.argv.includes('--dry');
  if (!file) throw new Error('usage: import-lastfm-scrape.ts <lastfm-scrobbles.json> [--dry]');

  const rows = JSON.parse(readFileSync(file, 'utf8')) as { ts: string; n: string; a: string }[];
  const [sinceRaw] = (await redisPipeline([['GET', SINCE_KEY]])) as (string | null)[];
  const since = sinceRaw ? Number(sinceRaw) : Infinity;

  const seen = new Set<string>();
  let dupes = 0, late = 0;
  const plays: Play[] = [];
  for (const r of rows) {
    const key = `${r.ts}|${r.n}|${r.a}`;
    if (seen.has(key)) { dupes++; continue; }
    seen.add(key);
    const t = parseLastfmTs(r.ts);
    if (t >= since) { late++; continue; }
    plays.push({ t, id: `lfm:${r.a}|${r.n}`, n: r.n, a: r.a });
  }
  plays.sort((a, b) => a.t - b.t);

  console.log(`${rows.length} rows -> ${plays.length} plays to import`);
  console.log(`skipped: ${dupes} duplicate rows, ${late} after live-sync cutoff`);
  if (plays.length) console.log(`range: ${dayOf(plays[0].t)} → ${dayOf(plays[plays.length - 1].t)}`);
  if (dry) return console.log('dry run, nothing written');

  const added = await recordPlays(plays);
  console.log(`added ${added} new plays (${plays.length - added} already stored)`);
}

if (process.argv[1]?.endsWith('import-lastfm-scrape.ts')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
