# GHIN Club Posting Monitor — Full Specification

> **Purpose of this document:** complete, implementation-neutral specification.
> An LLM (or developer) should be able to reproduce `Code.gs` from scratch using
> only this file. The authoritative implementation is `Code.gs`; where they
> diverge, `Code.gs` wins.

---

## 1. Problem statement

Golf club handicap committees need to know whether members are posting their
scores on time. USGA rules require every acceptable score to be posted. Members
who don't post distort their handicap index. This tool gives committee members a
weekly email digest and on-demand dashboard showing posting behaviour across the
entire club roster.

---

## 2. Platform

| Dimension | Value |
|---|---|
| Runtime | Google Apps Script (V8 engine), bound to a Google Spreadsheet |
| Language | JavaScript (ES2019 subset supported by Apps Script V8) |
| Services used | `SpreadsheetApp`, `UrlFetchApp`, `MailApp`, `ScriptApp`, `Utilities`, `Session` |
| External API | `https://api2.ghin.com/api/v1` (unofficial; same endpoints as ghin.com web app) |

---

## 3. GHIN API

### 3.1 Authentication

GHIN uses a two-token model:

**Static app bearer** (`static_token`)
- A long-lived (~weeks) base64 JWT that the ghin.com web app ships as a
  hardcoded credential.
- Used only to authenticate the login endpoint.
- Captured by the user from browser DevTools → Network → any `api2.ghin.com`
  request → `Authorization: Bearer <token>`.
- Stored in Config sheet; not committed to source control.
- When it expires the API returns `401`. User captures a fresh one from DevTools.

**Per-user JWT** (`golfer_user_token`)
- Obtained by POSTing credentials + static bearer to `/golfer_login.json`.
- Valid ~12 hours.
- Used for all subsequent API calls.
- Obtained fresh on every `refreshAll` run; not persisted.

### 3.2 Login

```
POST https://api2.ghin.com/api/v1/golfer_login.json
Authorization: Bearer <static_token>
Content-Type: application/json

{
  "user": {
    "email_or_ghin": "<email or GHIN number>",
    "password": "<password>",
    "remember_me": "true"
  },
  "token": "any_string",
  "source": "GHINcom"
}
```

Success response (HTTP 200):
```json
{
  "golfer_user": {
    "golfer_user_token": "<jwt>",
    "golfer_id": 12345678,
    "is_trial": false,
    ...
  }
}
```

Extract `golfer_user.golfer_user_token` as the per-user JWT.

Error responses: `400 Incorrect Credentials`, `401 Invalid Token` (static bearer
expired).

### 3.3 Scores

```
GET https://api2.ghin.com/api/v1/golfers/{ghin}/scores.json
    ?source=GHINcom
    &statuses=Validated
    &from_date_played=YYYY-MM-DD
    &page=1
    &per_page=20
Authorization: Bearer <golfer_user_token>
```

- `{ghin}` — the golfer's GHIN number (same as their `golfer_id`).
- `from_date_played` — ISO date; use 365 days ago to cover the full handicap
  revision window.
- `per_page` — max scores to return; 20 covers the 20-score handicap window.

Response structure:
```json
{
  "recent_scores":   { "scores": [ ...score objects... ] },
  "revision_scores": { "scores": [ ...score objects... ] },
  "9_hole_score":    { ... },
  "deleted_scores":  { ... },
  "score_history_stats": { ... }
}
```

Merge `recent_scores.scores` + `revision_scores.scores` (de-dup by `id` if
needed, though in practice they don't overlap).

**Score object fields used by this application:**

| Field | Type | Description |
|---|---|---|
| `played_at` | ISO date string | Date the round was played |
| `posted_at` | ISO date string | Date the score was posted (falls back to `created_at`) |
| `adjusted_gross_score` | number | Equitable stroke control adjusted gross |
| `differential` | number | Handicap differential for this score |
| `course_name` | string | Course name |
| `tee_name` | string | Tee set played |
| `posted_on_home_course` | boolean | True if posted at the golfer's home club |
| `handicap_index_display` | string | Golfer's handicap index at time of posting, e.g. `"6.6"` |
| `to_par_display_value` | string | Gross score relative to course par, e.g. `"+3"`, `"E"`, `"-1"` |
| `course_handicap` | string/number | Playing handicap for this round |
| `number_of_holes` | number | `9` or `18` |

### 3.4 Club roster

```
GET https://api2.ghin.com/api/v1/clubs/{club_id}/golfers.json
    ?page=1&per_page=100
Authorization: Bearer <golfer_user_token>
```

- Response headers: `total-count`, `total-pages`, `current-page`.
- Each golfer object: `id` (= GHIN number), `first_name`, `last_name`,
  `gender`, `status`, `handicap_index`, `low_hi`, `club_name`, plus masked
  `email` and `date_of_birth`.
- Note: `id` is the GHIN number on this endpoint (not `ghin`).

**Known Vashon Island Golf & Country Club IDs:**
- Men's club: `16087`
- Women's club: `16507`
- Association (Washington Golf): `20`

### 3.5 Rate limiting

Insert a 400 ms sleep between per-golfer score fetches (`Utilities.sleep(400)`).
Apps Script has a 6-minute execution limit; at 400 ms/golfer plus ~200 ms API
latency, ~117 golfers ≈ 70 seconds — well within limits.

---

## 4. Spreadsheet structure

Four sheets, all auto-created by `firstTimeSetup` / `ensureSheet_`:

### 4.1 Config (user-maintained)

Key/value pairs. Row 1 is a header (`key`, `value`). All other rows are
`[key, value]` pairs read by `readConfig_`.

| Key | Type | Default | Purpose |
|---|---|---|---|
| `email` | string | — | GHIN login email or GHIN# |
| `password` | string | — | GHIN login password |
| `static_token` | string | `PASTE_GHIN_BEARER_TOKEN_HERE` | App bearer captured from ghin.com |
| `lookback_days` | number | `90` | Reserved / unused in current code |
| `scores_per_golfer` | number | `20` | `per_page` param for scores fetch |
| `email_recipients` | string | — | Comma- or semicolon-separated recipient list |
| `email_subject` | string | `"GHIN Club Posting Dashboard"` | Subject line prefix |
| `email_send_on_refresh` | string | `"false"` | If `"true"`, auto-emails after each refresh |
| `exceptional_threshold` | number | `-5` | Net-to-par threshold for yellow highlighting. Scores at or below this value are highlighted. |
| `paused_until` | date / `yyyy-MM-dd` | _(empty)_ | Scheduled (trigger) runs exit early before this date. Manual runs ignore it. |
| `inactive_season_start` | `MM-dd` | `11-15` | Start (inclusive) of a yearly window in which scheduled runs exit early. Default is WA Golf's inactive season. |
| `inactive_season_end` | `MM-dd` | `03-01` | End (exclusive) of that window. Window may wrap the new year. Clear both to disable. |

`ensureConfigKeys_` is called on every `firstTimeSetup` run and appends any
missing keys without overwriting existing ones (idempotent).

### 4.2 Roster (user-maintained)

| Col | Header | Content |
|---|---|---|
| A | GHIN# | Golfer's GHIN number (string or number — trimmed on read) |
| B | Name | Display name (free text) |

Row 1 is a header. Rows 2+ are data. Blank rows in column A are skipped.
Order doesn't matter — each row is processed independently. Reordering the
roster does not affect output.

### 4.3 Dashboard (auto-written on every refresh)

11 columns. Row 1 is frozen header. Rows 2+ are cleared and rewritten on each
refresh.

| Col | Header | Type | Content |
|---|---|---|---|
| A | Name | string | Golfer display name from Roster |
| B | GHIN# | string | GHIN number |
| C | Index | string | Handicap index at time of most recent score (e.g. `"6.6"`) |
| D | Last Post | date string | Most recent `played_at` date |
| E | Days Since | number | Integer days between Last Post and refresh time |
| F | Posts 30d | number | Count of scores with `played_at` within last 30 days |
| G | Posts 90d | number | Count of scores with `played_at` within last 90 days |
| H | Avg Gap (days) | number | Mean days between consecutive rounds (blank if <2 scores) |
| I | Home % | number | Percentage of scores posted at home course (0–100) |
| J | Status | string | See §5.3 |
| K | Last 5 Net Scores | string | Comma-separated list of the 5 most recent **18-hole** net-to-par scores, newest first. Format: `"-2 (8), E (12), +1 (10)"` where the number in parens is the course handicap for that round. |

**Conditional formatting (applied on every refresh):**
- Col E (Days Since): red bg (`#f4cccc`) if >60, yellow (`#fff2cc`) if 31–60,
  green (`#d9ead3`) if ≤30.
- Col K (Last 5 Net Scores): cell background yellow (`#fff2cc`) if any token in
  the list is ≤ `exceptional_threshold`. Background white otherwise. Applied via
  `setBackgrounds` (not conditional format rules) so it updates on every refresh.

Row 1 is frozen. Columns auto-resized on every refresh.

### 4.4 RawScores (auto-written on every refresh)

9 columns. Row 1 header. All scores from all golfers across the refresh window.

| Col | Header | Content |
|---|---|---|
| A | GHIN# | Golfer GHIN |
| B | Name | Golfer name |
| C | Played On | `played_at` |
| D | Score | `adjusted_gross_score` |
| E | Differential | `differential` |
| F | Course | `course_name` |
| G | Tees | `tee_name` |
| H | Type | `"Home"` or `"Away"` |
| I | Posted On | `posted_at` (falls back to `created_at`) |

---

## 5. Business logic

### 5.1 Score fetch window

Always fetch scores with `from_date_played` = today − 365 days, `per_page` =
`scores_per_golfer` (default 20). This covers the full USGA handicap revision
window (best 8 of 20 most recent differentials).

The date filter is not applied to every bucket in the response, so older
rounds can be returned. Inactivity omission (§5.3) uses the latest `played_at`
in the response; only if the response is empty is a second fetch made with
`from_date_played` = today − 730 days.

Manual runs (no trigger event) send the auto-email only to
`Session.getActiveUser()` with a `[TEST] ` subject prefix; trigger runs send to
`email_recipients`.

### 5.2 Net-to-par calculation

**Only 18-hole scores** are included in the Last 5 Net Scores column. 9-hole
scores are filtered out (`number_of_holes === 18`).

For each qualifying score:
```
net_to_par = gross_to_par − course_handicap
```
where:
- `gross_to_par` = numeric value of `to_par_display_value`
  (`"E"` → 0, `"+3"` → 3, `"-2"` → −2)
- `course_handicap` = integer from `course_handicap` field

Display format: `"E"` for 0, `"+N"` for positive, `"-N"` for negative,
followed by ` (course_handicap)` in parentheses. If `course_handicap` is
missing or non-numeric, fall back to gross-to-par with no parenthetical.

Take the 5 most recent (newest first), join with `", "`.

### 5.3 Status flags

Applied in order (last match wins for the "Mostly away" check):

| Condition | Status |
|---|---|
| No scores in last 2 years (or ever) | Omitted from Dashboard, RawScores and email (stays on Roster) |
| No scores in last year | `"No scores in last year"` |
| Days since last post > 60 | `"Inactive"` |
| Days since last post > 30 | `"Slow"` |
| Neither of the above | `"OK"` |
| ≥ 5 scores AND home% < 20 | `"Mostly away — check"` (overrides OK/Slow) |
| API error | `"ERROR: <message>"` |

### 5.4 Exceptional score highlighting

`parseToPar_(t)` strips trailing ` (N)` parenthetical before parsing, so it
works for both raw `to_par_display_value` strings and the formatted
`"net (course_hcp)"` strings.

`hasExceptional_(text, threshold)` splits on `/, \s*/`, parses each token, and
returns true if any parsed value ≤ threshold (default −5).

The threshold is configurable via `Config!exceptional_threshold`. Negative
values mean under par; lower (more negative) = harder to trigger.

---

## 6. Menu and functions

### 6.1 Menu (added by `onOpen`)

| Item | Handler | Description |
|---|---|---|
| Refresh now | `refreshAll` | Full fetch + dashboard + optional auto-email |
| Refresh (debug — email me) | `refreshAllDebug` | Same, but captures trace and emails only to active user |
| Email dashboard now | `emailDashboard` | Send dashboard email to configured recipients without refreshing |
| Set up weekly refresh | `installTrigger` | Install/replace Monday 5 AM time-based trigger for `refreshAll` |
| First-time setup | `firstTimeSetup` | Create sheets + seed Config with defaults (idempotent) |

### 6.2 `refreshAll()`

1. Read config; log redacted summary.
2. Read roster; abort with alert if empty.
3. Call `login_` to get per-user JWT.
4. For each roster member:
   - Fetch scores via `fetchScores_`.
   - Append score rows to `rawRows`.
   - Compute dashboard row via `computeStats_`; append to `dashRows`.
   - On error: push error row, increment error count, continue.
   - Sleep 400 ms between golfers.
5. Write `rawRows` to RawScores (clear + rewrite cols 1–9 from row 2).
6. Write `dashRows` to Dashboard (clear + rewrite cols 1–11 from row 2).
7. Apply conditional formatting + freeze + auto-resize via `formatDashboard_`.
8. Apply K-column yellow backgrounds via `applyToParBackgrounds_`.
9. Toast: "Refreshed N golfers (M errors)".
10. If `email_send_on_refresh = "true"` AND not in debug mode, call
    `sendDashboardEmail_`.

### 6.3 `refreshAllDebug()`

1. Set `__debugActive = true`, clear `__debugBuf` and `__debugSampledScore`.
2. Capture `Session.getActiveUser().getEmail()` as sole recipient.
3. Call `refreshAll()` inside try/catch.
4. After completion (success or failure):
   - Render dashboard HTML via `buildDashboardHtml_` (if Dashboard has data).
   - Append timestamped trace from `__debugBuf` in a `<pre>` block.
   - Send combined email to active user only.
   - Subject prefix: `[DEBUG]`, suffix ` — FAILED` if exception was thrown.
5. Reset `__debugActive = false`, clear buffer.
6. Re-throw any exception.

**Debug sampling:** on the first golfer fetched during a debug run,
`fetchScores_` logs:
- Top-level response keys
- Score object keys
- All score fields matching `/hi|index|hand/i` with their values

This aids API field discovery without requiring separate tooling.

**Normal email suppression:** when `__debugActive` is true, the
`email_send_on_refresh` auto-send block in `refreshAll` is skipped entirely,
preventing the normal recipients from receiving an unintended email.

### 6.4 `login_(cfg)`

Validates that `email`, `password`, and `static_token` are non-empty and
non-placeholder before making the API call. Throws descriptive errors on
validation failure or HTTP error.

### 6.5 `fetchScores_(ghin, n, userToken, staticToken)`

Returns an array of score objects with the fields listed in §3.3. Falls back
to `staticToken` if `userToken` is falsy. Throws on HTTP ≥ 300.

### 6.6 `computeStats_(m, scores, now)`

Returns an 11-element array corresponding to the Dashboard columns A–K.

### 6.7 `sendDashboardEmail_(ss, cfg)` / `buildDashboardHtml_(headers, rows, cfg)`

- Reads 11 columns from Dashboard sheet.
- Sorts rows by Days Since descending (worst posters first); blanks sort last.
- Renders an HTML table with:
  - Summary pills: Active (≤30d), Slow (31–60d), Inactive (>60d), No data,
    avg posts/golfer in last 30d, total count.
  - Per-row colour on Days Since cell only (red/yellow/green).
  - Col K (Last 5 Net Scores): each token that parses ≤ `exceptional_threshold`
    is wrapped in a yellow rounded span
    (`background:#fff2cc; border-radius:3px; font-weight:600`).
  - Footer link to the spreadsheet.

### 6.8 `installTrigger()`

Deletes all existing `refreshAll` triggers, then creates a new weekly trigger:
`onWeekDay(MONDAY).atHour(5)`. Fires between 5:00–6:00 AM in the script's
timezone (set in Apps Script Project Settings — should be
`America/Los_Angeles`).

### 6.9 `debugGhin()`

A standalone low-level diagnostic function runnable from the Apps Script
editor's Run menu (not in the spreadsheet menu). Logs config, login attempt,
and a single golfer's score fetch with raw JSON output. Useful for validating
credentials without running a full refresh.

---

## 7. Helper functions

| Function | Signature | Description |
|---|---|---|
| `log_(msg)` | `(string) → void` | `console.log` + push to `__debugBuf` if debug active |
| `parseToPar_(t)` | `(string) → number\|null` | Parse `"E"`, `"+3"`, `"-2"` → 0, 3, −2. Strips trailing ` (N)` first. |
| `formatToPar_(v)` | `(number) → string` | Inverse of above: 0→`"E"`, 3→`"+3"`, −2→`"-2"` |
| `hasExceptional_(text, threshold)` | `(string, number) → boolean` | True if any comma-separated token parses ≤ threshold |
| `applyToParBackgrounds_(ss, dashRows, threshold)` | | Set K-column cell backgrounds; also ensures K1 header |
| `formatDashboard_(ss)` | | Apply conditional format rules + freeze row 1 + auto-resize |
| `ensureSheet_(ss, name, header)` | | Create sheet + write header only if sheet doesn't exist |
| `readConfig_(ss)` | `→ cfg object` | Read Config sheet into structured object with typed defaults |
| `ensureConfigKeys_(ss, kvs)` | | Append missing Config rows without overwriting existing |
| `readRoster_(ss)` | `→ [{ghin, name}]` | Read Roster sheet; skip blank GHIN rows |
| `writeBlock_(ss, name, startRow, rows, cols)` | | Clear + rewrite a rectangular range |
| `isoDaysAgo_(d)` | `(number) → string` | ISO date string for `d` days ago (UTC) |
| `formatDate_(d)` | `(Date) → string` | Format Date in script timezone as `yyyy-MM-dd` |

---

## 8. Debug mode internals

Three module-level variables:

```js
let __debugActive = false;   // gates log_ buffering
let __debugBuf = [];         // timestamped trace lines
let __debugSampledScore = false;  // ensures API field dump happens only once
```

`log_()` is the logging entrypoint for all refresh-path code. It always calls
`console.log` (visible in Apps Script execution log / Cloud Logging), and
additionally pushes a `HH:MM:SS message` string to `__debugBuf` when
`__debugActive` is true.

---

## 9. Configuration migration

`ensureConfigKeys_` is called during `firstTimeSetup`. When new Config keys are
added to the spec, add them to both the `ensureSheet_` call (for first-time
installs) and the `ensureConfigKeys_` call (for existing installs). This means
running "First-time setup" again is always safe and self-healing.

---

## 10. Constraints and known limitations

- **Email masking:** the club-roster API endpoint masks `email` and
  `date_of_birth` fields (e.g. `p*****@g*****.com`). This is GHIN privacy
  enforcement and cannot be bypassed.
- **9-hole scores excluded from Last 5 Net Scores.** They are still present in
  RawScores.
- **Score window:** only `recent_scores` + `revision_scores` are fetched — the
  ~20 scores in the active handicap revision window. Historical scores beyond
  this window are not available without separate pagination.
- **Apps Script 6-minute limit.** At 400 ms sleep + ~200 ms API latency, ~117
  golfers ≈ 70 seconds. Rosters beyond ~400 members may hit the limit. Mitigation
  would require chunked execution via continuation tokens in PropertiesService.
- **Static token rotation.** The app bearer rotates periodically (weeks to
  months). When it expires (`401 Invalid Token`), the user must capture a fresh
  one from DevTools and update `Config!static_token`. No code change required.
- **Apps Script text style limitations.** Per-character background colour within
  a cell is not supported by `TextStyle`. The Last 5 Net Scores column uses
  whole-cell background in the sheet and per-span HTML in email.
- **Trigger timezone.** The Monday 5 AM trigger fires in the script's project
  timezone. This must be set to `America/Los_Angeles` in Apps Script Project
  Settings for Pacific-time clubs.

---

## 11. File inventory

| File | Purpose |
|---|---|
| `Code.gs` | Single-file Apps Script implementation |
| `appsscript.json` | Apps Script manifest (runtime: V8, timezone, OAuth scopes) |
| `README.md` | User-facing setup and usage guide |
| `SPEC.md` | This file |
| `dump_vashon_roster.py` | Standalone Python script to dump club roster to CSV via GHIN API |
| `vashon_active_men_2026-06-10*.csv` | Cached Vashon Men's active roster (data file, not tracked in prod) |
| `vashon_active_women_2026-06-10*.csv` | Cached Vashon Women's active roster (data file, not tracked in prod) |

