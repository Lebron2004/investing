// Visit counts, anonymously, with GoatCounter (https://www.goatcounter.com): no cookies and no
// personal data, so no cookie banner is needed. The site owner's GoatCounter dashboard shows how
// many people visit, which pages (features) they use, and where they came from; the footer shows
// everyone the running total. GoatCounter counts a visit once per person per page per session, so
// the total is page visits, not people.
//
// Off until GOATCOUNTER is set to the site's GoatCounter code (the "xyz" in xyz.goatcounter.com).
// For the footer total, turn on "Allow adding visitor counts on your website" in GoatCounter's
// site settings.
export const GOATCOUNTER = 'stockwise-app';

// StockWise's own tracker (repository: stockwise-tracker, a Cloudflare Worker). Its address, like
// "https://stockwise-tracker.NAME.workers.dev", with no slash at the end. Empty = off. While both
// are set, visits are counted by both, and the Stats page and footer use the tracker's numbers.
export const TRACKER = '';

const local = () => typeof location !== 'undefined' && (/^(localhost|127\.|0\.0\.0\.0|\[?::1\]?$|192\.168\.|10\.)/.test(location.hostname) || location.protocol === 'file:');
const site = (code = GOATCOUNTER) => `https://${code}.goatcounter.com`;
let loaded = null;
let firstHit = true;

function load() {
  if (!loaded) {
    // Counted by hand on every page change (the site switches pages without reloading).
    window.goatcounter = { no_onload: true };
    loaded = new Promise((resolve) => {
      const s = document.createElement('script');
      s.async = true;
      s.src = 'https://gc.zgo.at/count.js';
      s.dataset.goatcounter = `${site()}/count`;
      s.onload = () => resolve(window.goatcounter?.count ? window.goatcounter : null);
      s.onerror = () => resolve(null); // blocked by an ad blocker: the site works the same
      document.head.append(s);
    });
  }
  return loaded;
}

// The page as GoatCounter sees it: "/investing/#/autopilot" (stock pages are grouped as #/stock).
export function pagePath(loc = location) {
  const route = (loc.hash.slice(1).split('?')[0] || '/').replace(/^\/stock\/.+/, '/stock');
  return `${loc.pathname}#${route}`;
}

export async function countPage(title) {
  if (local()) return;
  const t = title || document.title;
  if (TRACKER) sendHit({ path: pagePath(), title: t });
  if (!GOATCOUNTER) return;
  const gc = await load();
  gc?.count({ path: pagePath(), title: t });
}

// One page view for StockWise's own tracker. A plain-text body, so the browser sends it without
// asking first (no "preflight"), and sendBeacon still delivers it if the page is closing.
export function sendHit({ path, title }, { tracker = TRACKER, nav = globalThis.navigator, doc = globalThis.document, scr = globalThis.screen, fetchFn = globalThis.fetch } = {}) {
  if (!tracker) return false;
  const body = JSON.stringify({
    p: path,
    t: title,
    r: firstHit ? doc?.referrer || '' : '', // where they came from: only the page they arrived on
    w: scr?.width || 0,
    b: nav?.webdriver ? 1 : 0,
  });
  firstHit = false;
  const url = `${tracker}/hit`;
  try { if (nav?.sendBeacon?.(url, body)) return true; } catch { /* fall back */ }
  fetchFn?.(url, { method: 'POST', body, keepalive: true, mode: 'no-cors' }).catch(() => {});
  return true;
}

// Numbers from the tracker: `/live` (on the site now, today, all time) or `/stats?days=N`.
export async function trackerGet(path, { tracker = TRACKER, fetchFn = globalThis.fetch } = {}) {
  if (!tracker) return null;
  try {
    const r = await fetchFn(`${tracker}${path}`, { cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// "1,234" visits so far for the footer: from the tracker when it's on, else GoatCounter's total.
export async function visitorTotal({ code = GOATCOUNTER, tracker = TRACKER, fetchFn = globalThis.fetch } = {}) {
  if (local()) return null;
  if (tracker) {
    const live = await trackerGet('/live', { tracker, fetchFn });
    const n = live?.total?.people;
    if (n > 0) return n.toLocaleString('en-US');
  }
  if (!code) return null;
  try {
    const r = await fetchFn(`${site(code)}/counter/TOTAL.json`);
    if (!r.ok) return null;
    const { count } = await r.json();
    return typeof count === 'string' && /^[\d.,\s\u202f]+$/.test(count) && /[1-9]/.test(count) ? count.trim() : null;
  } catch { return null; }
}
