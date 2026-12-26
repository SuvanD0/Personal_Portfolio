// One-time backfill from Spotify "Extended streaming history" export.
// Usage:
//   vercel env pull --environment=production /tmp/prod.env
//   npx tsx --env-file=/tmp/prod.env scripts/import-spotify-history.ts <export-folder> [--dry]
// Reads Streaming_History_Audio_*.json, keeps track plays >= 30s (Spotify's "stream"),
// and only plays before music:sync:since so nothing double-counts with the live sync.
// Safe to re-run: ZADD NX dedupes.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { recordPlays, redisPipeline, SINCE_KEY, dayOf, type Play } from '../api/_lib/music.js';

const MIN_MS = 30_000;

function findFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return findFiles(p);
    return /^Streaming_History_Audio_.*\.json$/.test(f) ? [p] : [];
  });
}

async function main() {
  const dir = process.argv[2];
  const dry = process.argv.includes('--dry');
  if (!dir) throw new Error('usage: import-spotify-history.ts <export-folder> [--dry]');

  const files = findFiles(dir);
  if (!files.length) throw new Error(`no Streaming_History_Audio_*.json under ${dir}`);

  const [sinceRaw] = (await redisPipeline([['GET', SINCE_KEY]])) as (string | null)[];
  const since = sinceRaw ? Number(sinceRaw) : Infinity;

  let skippedShort = 0, skippedLate = 0;
  const plays: Play[] = [];
  for (const f of files) {
    for (const r of JSON.parse(readFileSync(f, 'utf8')) as any[]) {
      const uri: string | null = r.spotify_track_uri;
      if (!uri?.startsWith('spotify:track:') || !r.master_metadata_track_name) continue; // podcasts etc.
      if ((r.ms_played ?? 0) < MIN_MS) { skippedShort++; continue; }
      const t = new Date(r.ts).getTime();
      if (t >= since) { skippedLate++; continue; }
      plays.push({
        t,
        id: uri.slice('spotify:track:'.length),
        n: r.master_metadata_track_name,
        a: r.master_metadata_album_artist_name ?? '',
      });
    }
  }
  plays.sort((a, b) => a.t - b.t);

  console.log(`${files.length} files, ${plays.length} plays to import`);
  console.log(`skipped: ${skippedShort} under 30s, ${skippedLate} after live-sync cutoff`);
  if (plays.length) console.log(`range: ${dayOf(plays[0].t)} → ${dayOf(plays[plays.length - 1].t)}`);
  if (dry) return console.log('dry run, nothing written');

  const added = await recordPlays(plays);
  console.log(`added ${added} new plays (${plays.length - added} already stored)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
