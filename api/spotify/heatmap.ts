import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getDailyCounts, syncRecentlyPlayed } from '../_lib/music.js';

// Daily play counts from the stored history (Redis), filled by the
// `spotify-sync` schedule + one-time import of the Spotify data export.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  res.setHeader('Cache-Control', 's-maxage=1800, stale-while-revalidate=3600');

  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    // Opportunistic top-up so the grid is fresh even between scheduled runs.
    await syncRecentlyPlayed().catch((e) => console.error('heatmap inline sync failed:', e));
    return res.status(200).json({ data: await getDailyCounts() });
  } catch (error) {
    console.error('Spotify heatmap error:', error);
    return res.status(500).json({ error: 'Failed to fetch listening history' });
  }
}
