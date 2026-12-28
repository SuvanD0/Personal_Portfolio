// Slow Last.fm library scraper. Last.fm's API needs Pro and its site blocks
// plain HTTP clients (JS challenge), so this runs INSIDE a logged-in browser tab
// on https://www.last.fm/user/<you>/library and fetches pages same-origin.
//
// Paste into the devtools console (or run via Claude in Chrome). Progress:
//   window.__lfm.status()   -> { page, total, rows, errors, done }
//   window.__lfm.stop()     -> stop after current page
//   window.__lfm.download() -> save lastfm-scrobbles.json (also auto-saves at end)
// Output rows: { ts: "Monday 28 Dec 2026, 2:19pm", n: track, a: artist, al?: album }
// Timestamps are in the timezone set in your Last.fm profile.
(() => {
  const USER = location.pathname.split('/')[2];
  const DELAY_MS = 2500; // ~1 page / 2.5s, sequential
  const MAX_RETRIES = 6;

  const S = (window.__lfm = window.__lfm || { rows: [], page: 1, total: null, errors: 0, done: false, stopped: false });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function parse(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const total = Number(
      [...doc.querySelectorAll('.pagination-page a')].map((a) => a.textContent.trim()).pop() || 1
    );
    const rows = [...doc.querySelectorAll('tr.chartlist-row')]
      .map((r) => ({
        ts: r.querySelector('.chartlist-timestamp span')?.getAttribute('title') || null,
        n: r.querySelector('.chartlist-name a')?.textContent.trim(),
        a: r.querySelector('.chartlist-artist a')?.textContent.trim(),
        al: r.querySelector('.chartlist-image img')?.getAttribute('alt') || undefined,
      }))
      .filter((r) => r.ts && r.n); // drops the "scrobbling now" row (no timestamp)
    return { total, rows, ok: doc.querySelector('.chartlist') !== null };
  }

  S.status = () => ({ page: S.page, total: S.total, rows: S.rows.length, errors: S.errors, done: S.done });
  S.stop = () => (S.stopped = true);
  S.download = (name = 'lastfm-scrobbles.json') => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(S.rows)], { type: 'application/json' }));
    a.download = name;
    a.click();
  };

  S.run = async () => {
    S.stopped = false;
    while (!S.stopped && (S.total === null || S.page <= S.total)) {
      let tries = 0;
      for (;;) {
        try {
          const res = await fetch(`/user/${USER}/library?page=${S.page}`, { credentials: 'include' });
          if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
          const p = parse(await res.text());
          if (!p.ok) throw new Error('no chartlist (challenge?)');
          S.total = S.total ?? p.total;
          S.rows.push(...p.rows);
          break;
        } catch (e) {
          S.errors++;
          if (++tries > MAX_RETRIES) { S.stopped = true; S.lastError = String(e); return; }
          await sleep(DELAY_MS * 2 ** tries); // 5s, 10s, 20s ... backoff
        }
      }
      S.page++;
      await sleep(DELAY_MS);
    }
    if (!S.stopped) { S.done = true; S.download(); }
  };

  if (!S.running) { S.running = true; S.run().finally(() => (S.running = false)); }
  return S.status();
})();
