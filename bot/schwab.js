// Minimal Schwab Trader API client (https://developer.schwab.com). No dependencies, Node 18+.
//
//   • Log-in (OAuth): you sign in on Schwab's own page; this file only ever sees the one-time code
//     and the tokens Schwab returns. Your Schwab password never touches this program.
//   • Access tokens last 30 minutes and are refreshed automatically.
//   • The refresh token lasts 7 days. After that Schwab requires you to log in again
//     (node bot/schwab-bot.js login). That's Schwab's rule; no program can skip it.

import { readFile, writeFile, rename } from 'node:fs/promises';

const API = 'https://api.schwabapi.com';
export const REFRESH_DAYS = 7;

// --- Order builders (pure: these are the exact JSON bodies sent to Schwab) ------------------
const px = (n) => Number(n >= 1 ? n.toFixed(2) : n.toFixed(4));
const leg = (instruction, symbol, quantity) => ({ instruction, quantity, instrument: { symbol, assetType: 'EQUITY' } });
const single = (instruction, symbol, qty, type, price, duration = 'DAY') => ({
  orderStrategyType: 'SINGLE', session: 'NORMAL', duration, orderType: type,
  ...(type === 'STOP' ? { stopPrice: px(price) } : type === 'LIMIT' ? { price: px(price) } : {}),
  orderLegCollection: [leg(instruction, symbol, qty)],
});

// "1st Triggers OCO": buy with a limit (the most it will pay); once filled, a stop-loss and a profit
// target go live and whichever fills first cancels the other.
export function bracketOrder({ symbol, shares, limit, stop, target }) {
  if (!(shares > 0) || !(stop < limit) || !(target > limit)) throw new Error(`Refusing a malformed bracket for ${symbol}`);
  return {
    ...single('BUY', symbol, shares, 'LIMIT', limit),
    orderStrategyType: 'TRIGGER',
    childOrderStrategies: [exitOco({ symbol, shares, stop, target })],
  };
}

// Stop-loss + profit target for shares already owned (used after moving the stop to break-even).
// gtc: good till cancelled, for a position kept overnight (they still only trigger 9:30am–4pm).
export function exitOco({ symbol, shares, stop, target, gtc = false }) {
  const d = gtc ? 'GOOD_TILL_CANCEL' : 'DAY';
  return {
    orderStrategyType: 'OCO',
    childOrderStrategies: [single('SELL', symbol, shares, 'LIMIT', target, d), single('SELL', symbol, shares, 'STOP', stop, d)],
  };
}

export const marketSell = ({ symbol, shares }) => single('SELL', symbol, shares, 'MARKET');
// Partial shares ("Stock Slices") can only be bought and sold with market orders.
export const marketBuy = ({ symbol, shares }) => single('BUY', symbol, shares, 'MARKET');

// --- Reading order status ---------------------------------------------------------------
// Every single order inside a (possibly nested) order, with its fill price.
export function flattenOrder(o, out = []) {
  if (!o) return out;
  if (o.orderLegCollection?.length) {
    out.push({
      orderId: String(o.orderId ?? ''), status: o.status, type: o.orderType,
      instruction: o.orderLegCollection[0].instruction, symbol: o.orderLegCollection[0].instrument?.symbol,
      quantity: o.quantity ?? o.orderLegCollection[0].quantity, filledQuantity: o.filledQuantity ?? 0,
      stopPrice: o.stopPrice, price: o.price, fillPrice: fillPrice(o),
    });
  }
  for (const c of o.childOrderStrategies || []) flattenOrder(c, out);
  return out;
}

export function fillPrice(o) {
  const legs = (o.orderActivityCollection || []).flatMap((a) => a.executionLegs || []);
  const qty = legs.reduce((a, l) => a + (l.quantity || 0), 0);
  return qty ? legs.reduce((a, l) => a + l.price * l.quantity, 0) / qty : null;
}

export const isDone = (status) => ['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED', 'REPLACED'].includes(status);

// --- Client ------------------------------------------------------------------------------
export class Schwab {
  constructor({ appKey, appSecret, callbackUrl = 'https://127.0.0.1', tokenFile, fetchImpl = fetch }) {
    if (!appKey || !appSecret) throw new Error('appKey and appSecret are missing from bot/config.json');
    Object.assign(this, { appKey, appSecret, callbackUrl, tokenFile, fetch: fetchImpl });
    this.tokens = null;
  }

  loginUrl() {
    return `${API}/v1/oauth/authorize?client_id=${encodeURIComponent(this.appKey)}&redirect_uri=${encodeURIComponent(this.callbackUrl)}`;
  }

  // After logging in, Schwab sends the browser to https://127.0.0.1/?code=...&session=...
  // (the page won't load: that's expected). Paste that whole address here.
  async finishLogin(redirectedUrl) {
    const code = codeFrom(redirectedUrl);
    if (!code) throw new Error('That address has no ?code= in it. Copy the full address from the browser bar after logging in.');
    const t = await this.#token({ grant_type: 'authorization_code', code, redirect_uri: this.callbackUrl });
    await this.#saveTokens({ ...t, loggedInAt: Date.now() });
  }

  async loadTokens() {
    try { this.tokens = JSON.parse(await readFile(this.tokenFile, 'utf8')); } catch { this.tokens = null; }
    return this.tokens;
  }

  // Days until Schwab requires a new login (negative = expired).
  daysLeft(now = Date.now()) {
    return this.tokens?.loggedInAt ? REFRESH_DAYS - (now - this.tokens.loggedInAt) / 864e5 : -1;
  }

  async #token(form) {
    const res = await this.fetch(`${API}/v1/oauth/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${this.appKey}:${this.appSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Schwab login failed (${res.status}): ${body.error_description || body.error || 'unknown error'}`);
    return { access_token: body.access_token, refresh_token: body.refresh_token, expiresAt: Date.now() + (body.expires_in || 1800) * 1000 };
  }

  async #saveTokens(t) {
    this.tokens = { ...this.tokens, ...t };
    const tmp = `${this.tokenFile}.tmp`;
    await writeFile(tmp, JSON.stringify(this.tokens, null, 2), { mode: 0o600 });
    await rename(tmp, this.tokenFile);
  }

  async #accessToken() {
    if (!this.tokens) await this.loadTokens();
    if (!this.tokens?.refresh_token) throw new LoginNeeded('Not logged in to Schwab yet. Run: node bot/schwab-bot.js login');
    if (this.daysLeft() <= 0) throw new LoginNeeded('Your weekly Schwab login has expired. Run: node bot/schwab-bot.js login');
    if (Date.now() > this.tokens.expiresAt - 60e3) {
      let t;
      try {
        t = await this.#token({ grant_type: 'refresh_token', refresh_token: this.tokens.refresh_token });
      } catch (err) {
        // A new weekly login in another window replaces the refresh token: pick it up and retry.
        const before = this.tokens.loggedInAt;
        await this.loadTokens();
        if (!this.tokens || this.tokens.loggedInAt === before) throw new LoginNeeded(`Schwab refused the saved login (${err.message}). Run: node bot/schwab-bot.js login`);
        return this.#accessToken();
      }
      await this.#saveTokens({ access_token: t.access_token, expiresAt: t.expiresAt, refresh_token: t.refresh_token || this.tokens.refresh_token });
    }
    return this.tokens.access_token;
  }

  async request(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.fetch(`${API}${path}`, {
          method,
          headers: { Authorization: `Bearer ${await this.#accessToken()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(20000),
        });
      } catch (err) {
        if (err instanceof LoginNeeded) throw err;
        // Internet hiccup. Reading data or cancelling is safe to retry; placing an order is not
        // (it may have gone through), so that's reported instead.
        const placing = method === 'POST' && !path.includes('/previewOrder');
        if (!placing && attempt < 2) { await new Promise((r) => setTimeout(r, attempt ? 5000 : 2000)); continue; }
        throw new NetworkError(`Couldn't reach Schwab (${netReason(err)}) while ${describe(method, path)}${placing ? '. The order may or may not have been placed: check thinkorswim.' : '. Will try again.'}`);
      }
      if (res.status === 401 && attempt === 0) { this.tokens.expiresAt = 0; continue; } // token revoked early: refresh once
      if (res.status === 429 && attempt < 3) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
      const text = await res.text();
      const json = text ? (() => { try { return JSON.parse(text); } catch { return { raw: text }; } })() : null;
      if (!res.ok) throw new Error(`Schwab ${method} ${shownPath(path)} failed (${res.status}): ${json?.message || json?.errors?.[0]?.detail || text.slice(0, 200)}`);
      return { json, headers: res.headers, status: res.status };
    }
  }

  // --- Accounts & orders ---
  async accounts() { return (await this.request('GET', '/trader/v1/accounts/accountNumbers')).json; }
  async account(hash) { return (await this.request('GET', `/trader/v1/accounts/${hash}?fields=positions`)).json?.securitiesAccount; }

  async placeOrder(hash, order) {
    const { headers } = await this.request('POST', `/trader/v1/accounts/${hash}/orders`, order);
    const id = (headers.get('location') || '').split('/').pop();
    if (!id) throw new Error('Schwab accepted the order but didn\'t return an order number. Check thinkorswim before doing anything else.');
    return id;
  }
  // Asks Schwab whether it would accept an order, without placing it.
  async previewOrder(hash, order) { return (await this.request('POST', `/trader/v1/accounts/${hash}/previewOrder`, order)).json; }
  async getOrder(hash, id) { return (await this.request('GET', `/trader/v1/accounts/${hash}/orders/${id}`)).json; }
  async cancelOrder(hash, id) { await this.request('DELETE', `/trader/v1/accounts/${hash}/orders/${id}`); }

  // --- Market data ---
  async quotes(symbols) {
    const { json } = await this.request('GET', `/marketdata/v1/quotes?symbols=${symbols.map(encodeURIComponent).join(',')}&fields=quote`);
    const out = {};
    for (const [sym, v] of Object.entries(json || {})) {
      const q = v?.quote;
      if (q?.lastPrice > 0) out[sym] = { c: q.lastPrice, o: q.openPrice, h: q.highPrice, l: q.lowPrice, pc: q.closePrice, t: Math.floor((q.tradeTime || q.quoteTime || Date.now()) / 1000), realtime: v.realtime ?? null };
    }
    return out;
  }
  // 5-minute bars, by default the last 24 hours (asking for an explicit window is more reliable
  // than "period=1 day", which can return the previous session).
  async fiveMinuteBars(symbol, { start = Date.now() - 864e5, end = Date.now() } = {}) {
    const { json } = await this.request('GET', `/marketdata/v1/pricehistory?symbol=${encodeURIComponent(symbol)}&periodType=day&frequencyType=minute&frequency=5&startDate=${Math.floor(start)}&endDate=${Math.floor(end)}&needExtendedHoursData=false`);
    return (json?.candles || []).map((c) => ({ t: c.datetime, open: c.open, high: c.high, low: c.low, close: c.close }));
  }
  async marketOpenToday(day) {
    const { json } = await this.request('GET', `/marketdata/v1/markets?markets=equity&date=${day}`);
    const eq = json?.equity?.EQ ?? json?.equity?.equity ?? Object.values(json?.equity || {})[0];
    return eq ? !!eq.isOpen : true;
  }
  // Open today, and the regular session's closing time in New York minutes (780 on a 1pm half day).
  async marketHours(day) {
    const { json } = await this.request('GET', `/marketdata/v1/markets?markets=equity&date=${day}`);
    const eq = json?.equity?.EQ ?? json?.equity?.equity ?? Object.values(json?.equity || {})[0];
    if (!eq) return { open: true, closeMin: null };
    const end = Date.parse(eq.sessionHours?.regularMarket?.[0]?.end ?? '');
    let closeMin = null;
    if (Number.isFinite(end)) {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(end)).map((x) => [x.type, x.value]));
      closeMin = (Number(p.hour) % 24) * 60 + Number(p.minute);
    }
    return { open: !!eq.isOpen, closeMin };
  }
}

export class LoginNeeded extends Error {}
export class NetworkError extends Error {}

const netReason = (err) => {
  const code = err?.cause?.code || err?.code || err?.name;
  return { ENOTFOUND: 'no internet / DNS', ECONNRESET: 'connection reset', ETIMEDOUT: 'timed out', TimeoutError: 'timed out', ECONNREFUSED: 'connection refused', EAI_AGAIN: 'no internet / DNS', UND_ERR_CONNECT_TIMEOUT: 'timed out', UND_ERR_SOCKET: 'connection dropped' }[code] || code || err?.message || 'network error';
};
// Error messages show the address without the long account code (it isn't a password, but there's
// no reason to print it on screen).
const shownPath = (path) => path.split('?')[0].replace(/(\/accounts\/)[A-Za-z0-9]{20,}/, '$1…');
const describe = (method, path) => {
  const p = path.split('?')[0];
  if (p.includes('/quotes')) return 'getting prices';
  if (p.includes('/pricehistory')) return 'getting 5-minute bars';
  if (p.includes('/markets')) return 'checking market hours';
  if (p.includes('/previewOrder')) return 'previewing an order';
  if (method === 'POST') return 'placing an order';
  if (method === 'DELETE') return 'cancelling an order';
  if (p.includes('/orders/')) return 'checking an order';
  if (p.includes('/accounts')) return 'reading the account';
  return `calling ${p}`;
};

// The one-time code from the address Schwab redirects to. Accepts the full address, one without
// "https://" (some browsers drop it when copying), or just the code itself.
export function codeFrom(pasted) {
  const text = String(pasted || '').trim().replace(/^['"<]+|['">]+$/g, '');
  if (!text) return null;
  if (!/[?&]code=/.test(text)) return /^[A-Za-z0-9._~%@-]{20,}$/.test(text) ? decodeURIComponent(text) : null;
  try {
    return new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`).searchParams.get('code');
  } catch {
    const m = text.match(/[?&]code=([^&\s]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }
}
