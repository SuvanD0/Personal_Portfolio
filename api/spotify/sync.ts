// Private scheduled function (no public URL): stores recently-played into Redis.
// Schedule `spotify-sync` in vercel.json. Idempotent: ZADD NX dedupes overlapping runs.
import { handleSchedule } from '@vercel/schedules';
import { syncRecentlyPlayed } from '../_lib/music.js';

export const POST = handleSchedule(async (metadata) => {
  const result = await syncRecentlyPlayed();
  console.log(`spotify-sync ${metadata.executionId}:`, result);
});
