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

const local = () => typeof location !== 'undefined' && (/^(localhost|127\.|0\.0\.0\.0|\[?::1\]?$|192\.168\.|10\.)/.test(location.hostname) || location.protocol === 'file:');
const site = (code = GOATCOUNTER) => `https://${code}.goatcounter.com`;
const on = () => Boolean(GOATCOUNTER) && !local();
let loaded = null;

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
  if (!on()) return;
  const gc = await load();
  gc?.count({ path: pagePath(), title: title || document.title });
}

// "1,234" (GoatCounter formats it), or null when off, blocked or not enabled yet.
export async function visitorTotal({ code = GOATCOUNTER, fetchFn = globalThis.fetch } = {}) {
  if (!code || local()) return null;
  try {
    const r = await fetchFn(`${site(code)}/counter/TOTAL.json`);
    if (!r.ok) return null;
    const { count } = await r.json();
    return typeof count === 'string' && /^[\d.,\s\u202f]+$/.test(count) && /[1-9]/.test(count) ? count.trim() : null;
  } catch { return null; }
}
