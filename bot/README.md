# AutoPilot for Schwab: let the bot trade your Schwab account

This small program runs on **your computer** (or a cheap cloud server). It trades your Schwab
account by the rules you set on the AutoPilot page: today's budget, risk per trade, daily loss
limit, which stocks and sectors, and trading hours. Its trades show up in thinkorswim like any
other order.

It uses the same AutoPilot "brain" as the website (the one you can **Test** and **Train** there).

**What you'll still have to do:** log in to Schwab once a week. Schwab makes every app do this.
On the morning it's due, Start AutoPilot shows the login link before it starts. Everything else is automatic.

---

## The strategy now: trend-and-dip (real money since Dec 30, 2026)

The bot no longer day trades. Every day-trading version we tested (about 90 rules, more trades a
day, several at once, small wins) lost money on years it was never tuned on, while **trend-and-dip**
held up (see `research/README.md`). So since Dec 30, 2026 it trades that rule with your real money:

- **Once a day, 5 minutes before the close** (3:55pm, or 12:55pm on a half day), it checks the S&P 500
  (SPY) against its 200-day average, and whether today is closing weak (in the bottom 20% of its range).
- **Above the average, or below it but closing weak** → it holds **SPYM**, a cheap S&P 500 fund: it buys
  as many whole shares as the cash the account owns covers (a deposit buys more on the next check).
- **Below the average and not closing weak** → it sells the SPYM it bought and waits in cash.
- On most days there's nothing to do. Shares are held overnight and for days or weeks.
- **Never borrowed money:** it only spends the cash the account owns (even in a margin account), and
  it only ever sells SPYM it bought itself, never shares you bought.
- **Your routine stays the same:** double-click Start AutoPilot in the morning (or any time before
  3:55pm), and leave the Mac awake until the check is done. It stops on its own after the close.
- **Stopping it never sells the shares** (Ctrl+C, the STOP file, closing the window): holding is the
  strategy. To get out, sell SPYM in the Schwab app; the bot notices the next day.
- The **Nasdaq-100 version** (QQQM) keeps practising with a pretend $1,000, paper only.

What you'll see: a "Good morning" line (holding or in cash, and where the S&P 500 closed against its
average), a "Still running" line every 30 minutes, the 3:55pm decision, "Bought …" or "Sold …" once
Schwab fills it, and "Day done". `node bot/schwab-bot.js status` shows the position, the last 5
checks and the last 5 sales.

**To switch back to day trading:** `node bot/schwab-bot.js daytrade` (and `node bot/schwab-bot.js
trenddip` to return). Day trading doesn't touch SPYM the trend strategy bought. The sections below
about rules, stop-losses and "let the bot decide" describe day trading.

## Quick start on a Mac (about 15 minutes, once)

You need your Schwab app's **Client ID** and **Client Secret** (developer.schwab.com → Dashboard →
your app; use the copy icons). Older Schwab pages call them "App Key" and "Secret". The app's Callback
URL must be exactly `https://127.0.0.1`. Treat the Client Secret like a password: never post it or
screenshot it.

**1. Install Node.js.** Go to **nodejs.org** and download the **LTS** version for macOS. Open the
installer and click through it.

**2. Get StockWise.**
- Open **Terminal**: press Cmd+Space, type `Terminal`, press Enter.
- Paste this and press Enter:

```
cd ~/Documents && git clone https://github.com/Lebron2004/investing.git
```

- If your Mac offers to install "command line developer tools", click **Install**, wait, then paste
  the line again.
- This creates `Documents/investing`. With git, the Start file updates the bot by itself each morning.

**3. Set it up.** Paste this and press Enter:

```
cd ~/Documents/investing && node bot/schwab-bot.js setup
```

- Paste your **Client ID**, then your **Client Secret**, each followed by Enter.
- Your keys are typed only into your own Mac. They're saved in `bot/config.json`, which never goes to
  GitHub. Don't paste them anywhere else, and don't share them.
- When it asks how to size trades, press Enter for **1) Let the bot decide**.

**4. Log in to Schwab.**

```
node bot/schwab-bot.js login
```

1. Open the link it prints and log in with your normal Schwab username and password.
2. Approve access.
3. The browser lands on a page that won't load (`https://127.0.0.1/?code=...`). That's expected.
4. Copy the whole address from the address bar, paste it into Terminal and press Enter.
5. Do it within 30 seconds: the code expires.

**5. Test it.**

```
node bot/schwab-bot.js check --test-order
```

This shows your account and cash. It then places one buy order for a single share at half price,
so it won't fill, and cancels it right away. That proves orders work.

**6. Every morning:**
1. Open Finder → **Documents → investing → bot**.
2. Double-click **Start AutoPilot.command**.
   - The first time, macOS may say it can't verify the file. Right-click it → **Open** → **Open**.
3. A Terminal window opens. Leave it open. The bot:
   1. updates itself,
   2. asks you to log in to Schwab, but only once a week, when it's due,
   3. waits for 9:30am New York time,
   4. trades,
   5. sells everything by 3:55pm,
   6. stops by itself after the close.
4. Keep the Mac **plugged in with the lid open**. The window stops it from sleeping on its own.

**7. Going live.** It starts in **dry-run** mode: real Schwab prices and your real cash amount,
but **no real orders**. It writes "[dry run] Would send…" instead. Watch it for a few days. When
you're happy, run this in Terminal (type `LIVE` to confirm), and the next morning's start uses
real orders:

```
cd ~/Documents/investing && node bot/schwab-bot.js golive
```

**To stop it:** press **Ctrl+C** in its window. It sells what the bot holds, then stops. Avoid
closing the window while it holds shares. Your stop-losses stay at Schwab either way.

**Windows:** steps 1–5 are the same in Command Prompt (Git for Windows from git-scm.com gives you
`git`). Each morning, double-click **Start AutoPilot (Windows).bat** in the `bot` folder. Set
Settings → System → Power → Sleep to **Never** while it runs.

## "Let the bot decide": what it decides

You don't set a budget or limits: it uses all the cash Schwab says is available to trade, and
sizes everything from that. A few protections stay on no matter what, scaled to your account.
They're what keeps one bad day from wiping it out:

| Account cash | Risk per trade | Done for the day after | Trades per day | Positions at once |
|---|---|---|---|---|
| any amount | about 2% | about 4% down | no limit | up to 3 |

No daily trade limit since Dec 28, 2026: it takes every setup it finds. In practice that's about one
a day, so the old limit of 2 was rarely what held it back. With no limit, holding up to 3 at once
lost the least on the Jan 2024 – Sep 2026 replay, but every version of these day-trading rules lost
money there (see `research/README.md`). The stop-loss on every trade and the 4% daily stop stay on.

If it kept shares overnight, the money in them counts toward the day too (margin accounts): once
they're sold, the next trade can use all of it, not just the cash that was free in the morning.
(In a cash account that money settles the next day, so it isn't counted.)

**On every trade:**
- a stop-loss sits at Schwab;
- no margin, shorting or options;
- everything is sold by 3:55pm;
- the news, earnings and market-mood guards apply;
- it uses the newest settings the site's daily training found, but only when they held up on recent
  days the model never trained on (auto-learn).

**Account rules it follows:**
- **Cash accounts:** money from a sale settles the next business day, so it uses each dollar once a
  day. With about $100 that's usually one trade a day.
- **Margin accounts:** money from a sale can be used again right away (the bot still never borrows;
  it only uses the cash Schwab shows as available to trade). The old pattern-day-trader limit (3 day
  trades in 5 days under $25,000) no longer applies at Schwab, so the bot doesn't limit day trades.
  If a broker ever rejects an order for a rule like that, the bot reports it and moves on.

Want to set your own limits instead? Set them on the website's AutoPilot page, press **Download rules
for the Schwab bot**, and save the file as `bot/rules.json`.

---

## How it trades your money safely

- **One bracket order per trade.** Every buy goes to Schwab as a *1st Triggers OCO* order: a limit
  buy (never more than 0.5% above the breakout price), plus a **stop-loss** and a **profit target**
  that sit at Schwab. If your computer crashes or the internet drops, the stop is still there.
- It **never spends more than your budget** or the cash Schwab says is available to trade.
- It **never sells shares it didn't buy.** Anything else you own is left alone.
- If a buy doesn't fill within 90 seconds, it **cancels the buy** instead of chasing the price.
- It moves the stop to break-even when a trade is up, and it **sells by 3:55pm** (your setting),
  except a trade that's **in profit**: that one may stay open **one night** (on by default; turn
  "Keep winners overnight" off on the AutoPilot page to never hold overnight). Its stop and target
  are switched to *good till cancelled*, so they stay at Schwab even while the bot is off. Start the
  bot the next morning: it watches it and sells it by 3:55pm at the latest. Stops only trigger
  during market hours, so a stock that opens below its stop is sold at the opening price.
- **Spare cash is parked overnight** (margin accounts only; on by default, turn "Park spare cash
  overnight" off on the AutoPilot page to stop it). After 3:55pm, the cash the bot isn't using buys
  whole shares of **SPYM**, an S&P 500 fund (about $81 a share), and they're sold right after the
  next open, before the day's trading starts. Over the past year, holding SPYM from each close to
  the next open made about +10% after trading costs; its worst night was −2.2%. That's small money
  at $100 (one share), and it skips a night when less than one share's worth of cash is free (for
  example while a winner is held overnight). It only uses cash the account owns (never borrowed money),
  never sells shares you owned before, and sits out on fearful days. It also sits out while the
  S&P 500 is below its 200-day average (a downtrend): on 5 years of prices, parking every night
  made +12% on the parked cash with a worst drop of −24%; uptrend nights only made +20% with a
  worst drop of −14% (2022's bear market cost −17% every night, −6.5% uptrend only). If Schwab turns the order
  down, it says so and stops trying. Start the bot the next morning so it can sell them (or sell
  them yourself in the Schwab app).
- After the daily loss limit, or any error talking to Schwab, it **stops opening new trades**
  for the day.
- **Loss guards** (on by default, set on the AutoPilot page):
  - It skips stocks with risky news in the last 2 days: lawsuits, downgrades, guidance cuts, stock offerings and similar.
  - It skips stocks reporting earnings today or tomorrow.
  - It trades half size when the market is nervous, and sits out when it's fearful.
- **Dry run first.** Out of the box it uses real Schwab prices but sends **no orders**. You switch
  to real orders yourself with `golive`.

---

## Step 1: Get Schwab API access (one time, takes a few days)

1. Go to **developer.schwab.com** and create an account. It's separate from your trading login.
   Use the same email.
2. Go to **Dashboard → Apps → Create App**.
   - **API products:** choose **Accounts and Trading Production** *and* **Market Data Production**.
   - **Callback URL:** type exactly `https://127.0.0.1`
   - **Order limit:** 120 per minute is fine.
3. Submit. The status goes from *Approved – Pending* to **Ready For Use**. That usually takes a
   few business days.
4. Open the app and copy its **App Key** and **Secret**. You'll paste them in Step 3.

> Schwab's website wording changes now and then. If a label looks different, pick the closest match.

## Step 2: Install Node.js and download StockWise

1. Install **Node.js LTS** from **nodejs.org** (the big green button). Use the default options.
2. On GitHub, open this repository → green **Code** button → **Download ZIP**. Unzip it, e.g. into
   `Documents\investing`.
3. Open a terminal in that folder:
   - **Windows:** open the folder in File Explorer, click the address bar, type `cmd` and press Enter.
   - **Mac:** right-click the folder → *New Terminal at Folder*.

## Step 3: Set it up

```
node bot/schwab-bot.js setup
```

Paste your App Key and Secret. It also asks two more things:

- **An ntfy topic (optional, recommended).** This sends notifications to your phone.
  1. Install the free **ntfy** app.
  2. Subscribe to a hard-to-guess topic name, e.g. `stockwise-jash-83kd2`.
  3. Type the same name here.
- **The last 4 digits of the account to trade.** Press Enter to use your first account.

Your keys are saved in `bot/config.json` on your computer only. That file is never uploaded to
GitHub.

## Step 4: Your rules

1. On the website's **AutoPilot** page, set your rules.
2. Press **Download rules for the Schwab bot**.
3. Save the file as `bot/rules.json` inside the folder from Step 2.

Change your rules any time the same way, then restart the bot.

If you tick **Auto-learn** on the AutoPilot page, the Schwab bot also downloads the site's latest
learned settings each morning. These are the entry/exit settings and big-investor tips that tested
best on recent days the model never trained on. It uses them only if they also beat the defaults
on those days. Your budget and loss limits are never changed.

## Step 5: Log in and test

```
node bot/schwab-bot.js login
```

1. Open the link it prints and log in with your normal Schwab username and password.
2. Approve access.
3. The browser lands on a page that **won't load** (`https://127.0.0.1/?code=...`). That's expected.
4. Copy the whole address from the address bar and paste it into the terminal.
5. Do this within about 30 seconds: the code expires.

Then check the connection:

```
node bot/schwab-bot.js check
node bot/schwab-bot.js check --test-order
```

`check` shows:

- your account type,
- the cash it can trade,
- a live SPY price,
- your rules.

`--test-order` places a real buy order for 1 share of Ford at **half price**, so it won't fill,
then cancels it. That proves orders work before any real trade.

## Step 6: Dry run (do this for a couple of weeks)

```
node bot/schwab-bot.js run
```

Leave the window open. It wakes up before 9:30am New York time, picks its watchlist, and does
everything except send orders. Instead it prints `[dry run] Would send: ...` and keeps paper results.

- `node bot/schwab-bot.js status` shows today's activity (run it in a second window).
- Daily logs are saved in `bot/logs/`.

## Step 7: Go live

When you're happy with the dry-run results:

```
node bot/schwab-bot.js golive      (type LIVE to confirm)
node bot/schwab-bot.js run
```

Go back with `node bot/schwab-bot.js dryrun`.

---

## Keeping it running "without touching anything"

- **Your computer must be on and awake until about 4:05pm New York time** on weekdays (trend-and-dip
  only acts at 3:55pm; day trading needs it from about 9:15am).
  - **Windows:** Settings → System → Power → *Sleep: Never* (when plugged in).
  - **Mac:** System Settings → Battery/Energy → prevent sleep when the display is off.
- **To start it automatically each morning on Windows:**
  1. Open Task Scheduler → *Create Basic Task* → Daily, 9:00am.
  2. Choose *Start a program*.
  3. Program: `node`. Arguments: `bot/schwab-bot.js run`. Start in: your StockWise folder.
- **Or rent a small always-on server** (any $5/month Linux VPS) and run it there with the same commands.

## Dip-buy paper test

Each time the bot starts (and each new day in all-week mode) it prints one line about the
**dip-buy paper test**: Wall Street's RSI-2 dip-buying strategy, tried with $102 of pretend money
since Dec 16, 2026 (funds only, and funds + stocks), plus a second pretend account with $1,000 in
funds + stocks holding 3 at a time (the version to use once the real account grows to about
$1,000). The website works it out after each close
from real closing prices; the full details are on the website's AutoPilot page. It's paper only:
nothing is bought or sold.

## Trend-and-dip paper test

A second line reports the **trend-and-dip paper test** (since Dec 22, 2026): the one rule that held
up when about 90 trading rules were tested on years they were never designed on (see
`research/README.md`; every day-trading rule lost money after costs). It holds an index fund while
it's above its 200-day average; below it, it holds only for a day right after a weak close. Pretend
$202 in SPYM (S&P 500) and pretend $1,000 in QQQM (Nasdaq-100), whole shares at the close, each
compared with simply holding the same fund. Paper only, like the dip-buy test. Since Dec 30, 2026 the
real bot trades the S&P 500 version, so this is a check on it (the paper test uses the closing price,
the bot decides at 3:55pm; over 60 days the two disagreed on about 1 day in 20).

**Practice in the bot.** Before it traded real money, the bot practised the rule itself: an
**S&P 500 version** with your account's money (Dec 23–29, 2026; it matched the closing prices on all
4 days) and a **Nasdaq-100 version** with a pretend $1,000 (since Dec 29, 2026, buying QQQM; one share
is about $280, more than the account had). The Nasdaq-100 one keeps going: 5 minutes before the close
it prints what it *would* do, like `[practice] Nasdaq-100 trend-and-dip would BUY 3 QQQM …`, and
keeps a pretend account. It never sends an order. `node bot/schwab-bot.js status` shows it with its
last 5 days, and each "Day done" line includes it.

## Half days

On days the market closes early (1pm, like Dec 24 and the day after Thanksgiving), the bot reads the
closing time from Schwab each morning. Trend-and-dip checks at 12:55pm instead of 3:55pm. Day trading:
no new buys after noon, day trades sold by 12:55pm. The day ends at 1pm. If Schwab doesn't answer,
it uses its own list of half days.

## Stopping it (kill switches)

**Trend-and-dip:** any of these stops trading for the day and cancels an order still waiting, but
**keeps the SPYM it holds** (to sell it, sell SPYM in the Schwab app). **Day trading:** any of these
cancels the bot's open orders, sells what *the bot* bought, and stops trading for the day:

- Press **Ctrl+C** in the bot window.
- Run `node bot/schwab-bot.js stop` (it creates a `bot/STOP` file; the bot starts fresh the next day).
- **From your phone:** in the ntfy app, publish any message to your topic name plus `-stop`
  (e.g. `stockwise-jash-83kd2-stop`).

You can also always close a position yourself in thinkorswim. The bot notices and moves on.

## Leave it running all week (optional)

Instead of starting it every morning, double-click **Start AutoPilot (all week).command** once,
for example on Monday morning. It trades 9:30am–4pm New York time every market day, and waits
overnight and on weekends until you close the window or press Ctrl+C.

- Keep the Mac **plugged in with the lid open** the whole time.
- It asks for the Schwab login when it starts if the login would run out within 5 days, so one
  login covers the week.
- It doesn't download updates while it runs. Restart it (Ctrl+C, then double-click again) to get them.
- It doesn't trade in the overnight session (8pm–4am): Schwab's stop-losses only work 9:30am–4pm,
  trading at night is thin, and the bot's method is built around the opening bell.

## The weekly login

Schwab's login lasts **7 days**. When you double-click Start AutoPilot and the login has less than a
day left, it shows the login link first: log in, paste the address, and the bot starts as usual.
That way it never runs out in the middle of a trading day.

To renew at another time, open a second terminal in the folder and run `node bot/schwab-bot.js login`. The running
bot picks up the new login by itself. If the login runs out, the bot pauses safely. Orders already
at Schwab, including your stops, stay in place.

## Honest limits

- **It hasn't traded a real Schwab account yet.** The order handling is tested against a simulated
  Schwab, not the real one, so do the dry run and `check --test-order` first, and watch the first
  live trades in thinkorswim.
- **Cash accounts:** money from a sale settles the next business day. The bot uses each dollar only
  once per day, so with $100 it makes about one trade a day.
- **Day-trade limits:** the old pattern-day-trader rule (3 day trades in 5 days under $25,000) no longer
  applies at Schwab, so it's off by default. You can turn it on in your rules if your broker requires it.
- **Prices can jump straight through a stop.** For example, bad news can make a stock jump past your
  stop. When that happens, the loss can be bigger than planned. That's true for every trader.
- The AI ranks which stocks are likely to *move*, not which direction. Day trading is risky, and most
  day traders lose money. Only use money you can afford to lose.
