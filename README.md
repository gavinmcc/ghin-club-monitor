# GHIN Club Monitor

A zero-friction Google Sheets dashboard for monitoring score-posting habits
across a golf club's GHIN members. No programming required for the end user
once it's set up.

## What it does

For each golfer in the roster, pulls recent rounds from GHIN and surfaces:

- Last post date + days since
- Posts in the last 30 / 90 days
- Average gap between rounds
- Home vs away ratio (a soft sandbagger tell)
- Status flag (`OK` / `Slow` / `Inactive` / `Mostly away — check`)

Optionally emails the dashboard as a color-coded HTML table to a configurable
list of recipients, on demand or on a weekly schedule.

## Setup

1. Open Google Drive → **New → Google Sheets**. Name it whatever you like.
2. **Extensions → Apps Script**. Replace the empty `Code.gs` with the contents
   of [`Code.gs`](Code.gs). Save.
3. Reload the Sheet. A new **GHIN** menu appears.
4. **GHIN → First-time setup**. Authorize when prompted.
5. Fill in the **Config** sheet:
   - `email`, `password` — your GHIN login
   - `static_token` — capture from ghin.com (see [Capturing the bearer token](#capturing-the-bearer-token))
   - `email_recipients` — comma-separated emails for the digest (optional)
   - `email_send_on_refresh` — `true` to auto-email after each refresh
6. Paste GHIN numbers + names into the **Roster** sheet.
7. **GHIN → Refresh now**. The Dashboard and RawScores tabs populate.
8. **GHIN → Set up weekly refresh** to schedule it (Mondays ~5 AM).

## Configuration

| Key | Default | Purpose |
|---|---|---|
| `email` | — | Your GHIN login email or GHIN# |
| `password` | — | Your GHIN password |
| `static_token` | _(empty — capture your own; see below)_ | App bearer captured from ghin.com |
| `lookback_days` | 90 | (reserved) |
| `scores_per_golfer` | 20 | Max scores to fetch per golfer |
| `email_recipients` | — | Comma- or semicolon-separated recipient list |
| `email_subject` | "GHIN Club Posting Dashboard" | Email subject prefix |
| `email_send_on_refresh` | `false` | If `true`, emails after each refresh. Scheduled runs go to `email_recipients`; **Refresh now** from the menu is a test run and emails only you, with a `[TEST]` subject. |
| `paused_until` | _(empty)_ | `yyyy-MM-dd`. Scheduled refreshes do nothing before this date (e.g. off-season when posting is suspended). Manual **Refresh now** still runs. |
| `inactive_season_start` | `11-15` | `MM-dd`. Start of the yearly inactive posting season (inclusive). Scheduled refreshes skip from here… |
| `inactive_season_end` | `03-01` | …until this `MM-dd` (exclusive). Defaults follow [WA Golf](https://wagolf.org/news/inactive-score-posting-season-begins-november-15). Clear both to disable. |

## How it works

GHIN has no public API, but the iOS/Android/web apps hit `api2.ghin.com`. The
script:

1. POSTs to `/api/v1/golfer_login.json` using a static app bearer token to get a
   per-user JWT.
2. GETs `/api/v1/golfers/{ghin}/scores.json` for each roster member, merging
   `recent_scores` + `revision_scores` (typically the last ~21 rounds — the
   current handicap revision window).
3. Computes posting stats and writes to the Dashboard.

## Capturing the bearer token

The script needs the static app bearer that the GHIN website itself sends.
It's not a secret per se — your browser sends it on every login — but it
rotates periodically, so this repo ships without one.

1. Open <https://www.ghin.com/login> in Chrome.
2. **Cmd+Option+I** (or right-click → Inspect) → **Network** tab → check
   **Preserve log**.
3. Filter for `api2`. Log in normally.
4. Click any request to `api2.ghin.com` (e.g. `golfer_login.json`).
5. **Headers → Request Headers**: copy the value after `Bearer ` in the
   `Authorization` header.
6. Paste into `Config!static_token` in your Sheet.

When the token rotates (you'll see `401 Invalid Token`), repeat the steps
and paste the new value. No code change needed.

## Troubleshooting

Use **GHIN → First-time setup** repeatedly without fear — it's idempotent and
only appends missing Config keys.

Run the `debugGhin` function from the Apps Script editor (Run dropdown) to see
step-by-step output: config, login, roster, scores fetch, raw bucket counts.

### Common issues

- **`401 Invalid Token`** — GHIN rotated the static bearer. Capture a fresh
  one from `ghin.com` DevTools → Network → any `api2.ghin.com` request →
  Request Headers → `Authorization: Bearer <copy this>`. Paste into
  `Config!static_token`.
- **`400 Incorrect Credentials`** — wrong email or password in Config.
- **`scores count: 0`** — fetch worked but parsing failed. The endpoint
  buckets scores under `recent_scores.scores` and `revision_scores.scores`.

## Privacy

Posted scores are visible via GHIN's public lookup, but if you're tracking
patterns across club members, tell the club. The "Mostly away — check" flag is
a conversation starter, not an accusation.

## Disclaimer

Unofficial. Not affiliated with the USGA or GHIN. The static bearer token
this script uses is the same one your browser sends when you log in to
ghin.com — extracting it is not a security bypass, it's just a different
client. Don't abuse the rate limits.

## License

MIT — see [LICENSE](LICENSE).
