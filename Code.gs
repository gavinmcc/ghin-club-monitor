/**
 * GHIN Club Posting Monitor — Google Apps Script
 *
 * Sheets used (auto-created on first run):
 *   Config     — key/value: email, password, static_token, lookback_days, scores_per_golfer,
 *                 email_recipients (comma-sep), email_subject, email_send_on_refresh (true/false),
 *                 paused_until (yyyy-MM-dd; scheduled refreshes skip until this date),
 *                 inactive_season_start / inactive_season_end (MM-dd; scheduled refreshes
 *                 skip every year in this window — default is WA Golf's Nov 15 → Mar 1)
 *   Roster     — A: GHIN#, B: Name (you fill this in)
 *   Dashboard  — computed stats per golfer (auto-written)
 *   RawScores  — flat list of recent scores (auto-written, used for the dashboard)
 *
 * Menu: "GHIN" → "Refresh now" / "Email dashboard now" / "Set up nightly refresh"
 */

const GHIN_BASE = 'https://api2.ghin.com/api/v1';

// Golfers with no score played within this many days (or ever) are left off
// the Dashboard, RawScores and email. They stay on the Roster.
const OMIT_INACTIVE_DAYS = 730;

// Static app bearer used by the GHIN web app. Capture your own from ghin.com:
//   1. Log in at https://www.ghin.com/login
//   2. DevTools → Network → click any api2.ghin.com request
//   3. Copy the value after 'Bearer ' in the Authorization request header
// Paste it into Config!static_token (preferred) or replace this default.
const DEFAULT_STATIC_TOKEN = 'PASTE_GHIN_BEARER_TOKEN_HERE';

// Debug mode: when active, log_() also captures into __debugBuf so we can
// email the full trace to the active user only. Set/cleared by refreshAllDebug().
let __debugActive = false;
let __debugBuf = [];
let __debugSampledScore = false;
function log_(msg) {
  console.log(msg);
  if (__debugActive) {
    __debugBuf.push(new Date().toISOString().slice(11, 19) + ' ' + msg);
  }
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('GHIN')
    .addItem('Refresh now', 'refreshAll')
    .addItem('Refresh (debug — email me)', 'refreshAllDebug')
    .addItem('Email dashboard now', 'emailDashboard')
    .addItem('Set up weekly refresh', 'installTrigger')
    .addItem('First-time setup', 'firstTimeSetup')
    .addToUi();
}

function firstTimeSetup() {
  const ss = SpreadsheetApp.getActive();
  ensureSheet_(ss, 'Config', [
    ['key', 'value'],
    ['email', 'your-ghin-email@example.com'],
    ['password', 'your-ghin-password'],
    ['static_token', DEFAULT_STATIC_TOKEN],
    ['lookback_days', 90],
    ['scores_per_golfer', 20],
    ['email_recipients', 'someone@example.com, another@example.com'],
    ['email_subject', 'GHIN Club Posting Dashboard'],
    ['email_send_on_refresh', 'false'],
    ['exceptional_threshold', -5],
    ['paused_until', ''],
    ['inactive_season_start', "'11-15"],
    ['inactive_season_end', "'03-01"],
  ]);
  ensureConfigKeys_(ss, [
    ['email_recipients', 'someone@example.com, another@example.com'],
    ['email_subject', 'GHIN Club Posting Dashboard'],
    ['email_send_on_refresh', 'false'],
    ['exceptional_threshold', -5],
    ['paused_until', ''],
    ['inactive_season_start', "'11-15"],
    ['inactive_season_end', "'03-01"],
  ]);
  ensureSheet_(ss, 'Roster', [['GHIN#', 'Name']]);
  ensureSheet_(ss, 'Dashboard', [[
    'Name', 'GHIN#', 'Index', 'Last Post', 'Days Since',
    'Posts 30d', 'Posts 90d', 'Avg Gap (days)', 'Home %', 'Status',
    'Last 5 Net Scores',
  ]]);
  ensureSheet_(ss, 'RawScores', [[
    'GHIN#', 'Name', 'Played On', 'Score', 'Differential',
    'Course', 'Tees', 'Type', 'Posted On',
  ]]);
  SpreadsheetApp.getUi().alert(
    'Setup complete.\n\n' +
    '1) Fill in Config!B2:B3 with your GHIN login.\n' +
    '2) Paste GHIN numbers + names into Roster.\n' +
    '3) GHIN → Refresh now.'
  );
}

function refreshAll(e) {
  const t0 = Date.now();
  log_('=== refreshAll start ===');
  const ss = SpreadsheetApp.getActive();
  const cfg = readConfig_(ss);
  // Time-driven triggers pass an event object; menu runs don't. Only the
  // scheduled run honours the pause, so "Refresh now" still works off-season,
  // and manual runs email only the person running them.
  const scheduled = !!(e && e.triggerUid);
  if (scheduled) {
    const now = new Date();
    if (cfg.pausedUntil && now < cfg.pausedUntil) {
      log_('SKIP: scheduled refresh paused until ' + formatDate_(cfg.pausedUntil));
      return;
    }
    if (inInactiveSeason_(now, cfg.inactiveSeasonStart, cfg.inactiveSeasonEnd)) {
      log_('SKIP: inactive posting season (' + cfg.inactiveSeasonStart.join('-') +
           ' to ' + cfg.inactiveSeasonEnd.join('-') + ')');
      return;
    }
  }
  log_('Config: email=' + (cfg.email || '(empty)') +
              ', password=' + (cfg.password ? 'set' : 'EMPTY') +
              ', static_token=' + (cfg.staticToken ? cfg.staticToken.length + ' chars' : 'EMPTY') +
              ', recipients=' + (cfg.emailRecipients || '(none)') +
              ', send_on_refresh=' + cfg.emailSendOnRefresh);
  const roster = readRoster_(ss);
  log_('Roster size: ' + roster.length);
  if (!roster.length) {
    log_('ABORT: roster empty');
    SpreadsheetApp.getUi().alert('Roster is empty. Add GHIN numbers + names to the Roster sheet.');
    return;
  }

  let userToken;
  try {
    userToken = login_(cfg);
    log_('Login OK, jwt=' + (userToken ? userToken.slice(0, 16) + '...' : 'MISSING'));
  } catch (e) {
    log_('LOGIN FAILED: ' + e.message);
    SpreadsheetApp.getUi().alert('Login failed: ' + e.message + '\n\nCheck Config email/password and static_token.');
    throw e;
  }

  const rawRows = [];
  const dashRows = [];
  const now = new Date();
  let okCount = 0, errCount = 0, omitCount = 0;

  roster.forEach((m, i) => {
    try {
      const scores = fetchScores_(m.ghin, cfg.scoresPerGolfer, userToken, cfg.staticToken);
      log_('  [' + (i + 1) + '/' + roster.length + '] ' + m.name + ' (' + m.ghin + '): ' + scores.length + ' scores');
      // GHIN's from_date_played doesn't filter every bucket, so judge by the
      // actual dates returned; only re-fetch wider if nothing came back.
      let last = lastPlayed_(scores);
      if (!last) {
        Utilities.sleep(400);
        last = lastPlayed_(fetchScores_(m.ghin, 1, userToken, cfg.staticToken, OMIT_INACTIVE_DAYS));
      }
      if (!last || (now - last) / 86400000 > OMIT_INACTIVE_DAYS) {
        log_('    omitted: last played ' + (last ? formatDate_(last) : 'never'));
        omitCount++;
        Utilities.sleep(400);
        return;
      }
      scores.forEach(s => rawRows.push([
        m.ghin, m.name, s.played_at, s.adjusted_gross_score,
        s.differential, s.course_name, s.tee_name, s.is_home ? 'Home' : 'Away', s.posted_at,
      ]));
      dashRows.push(computeStats_(m, scores, now));
      okCount++;
      Utilities.sleep(400); // be polite
    } catch (e) {
      log_('  [' + (i + 1) + '/' + roster.length + '] ' + m.name + ' (' + m.ghin + '): ERROR ' + e.message);
      dashRows.push([m.name, m.ghin, '', '', '', '', '', '', '', 'ERROR: ' + e.message, '']);
      errCount++;
    }
  });

  log_('Fetched: ' + okCount + ' OK, ' + errCount + ' errors, ' + omitCount + ' omitted, ' +
       rawRows.length + ' total score rows');

  writeBlock_(ss, 'RawScores', 2, rawRows, 9);
  writeBlock_(ss, 'Dashboard', 2, dashRows, 11);
  applyToParBackgrounds_(ss, dashRows, cfg.exceptionalThreshold);
  formatDashboard_(ss);
  log_('Sheets written; toast');
  ss.toast('Refreshed ' + okCount + ' golfers (' + errCount + ' errors, ' + omitCount +
           ' omitted as inactive 2+ years)', 'GHIN', 5);

  if (__debugActive) {
    log_('Debug mode active — suppressing normal recipients email');
  } else if (String(cfg.emailSendOnRefresh).toLowerCase() === 'true') {
    const to = scheduled ? null : Session.getActiveUser().getEmail();
    log_('Email auto-send enabled, calling sendDashboardEmail_' + (to ? ' (test run, to ' + to + ' only)' : ''));
    try {
      sendDashboardEmail_(ss, cfg, to);
      log_('Email sent to: ' + (to || cfg.emailRecipients));
    } catch (e) {
      log_('EMAIL FAILED: ' + e.message);
    }
  } else {
    log_('Email auto-send disabled (email_send_on_refresh=' + cfg.emailSendOnRefresh + ')');
  }
  log_('=== refreshAll done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's ===');
}

function refreshAllDebug() {
  __debugActive = true;
  __debugBuf = [];
  __debugSampledScore = false;
  const me = Session.getActiveUser().getEmail();
  log_('=== DEBUG MODE — emailing trace to ' + me + ' only ===');
  let err = null;
  try {
    refreshAll();
  } catch (e) {
    err = e;
    log_('refreshAll threw: ' + e.message);
  }
  // Build email: dashboard HTML + log buffer in <pre>.
  const ss = SpreadsheetApp.getActive();
  const cfg = readConfig_(ss);
  let body = '<p style="color:#666;font-family:Arial,sans-serif;font-size:12px;">DEBUG run — visible only to you.</p>';
  try {
    const sh = ss.getSheetByName('Dashboard');
    if (sh.getLastRow() >= 2) {
      const headers = sh.getRange(1, 1, 1, 11).getValues()[0];
      const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 11).getValues();
      rows.sort((a, b) => {
        const x = typeof a[4] === 'number' ? a[4] : -1;
        const y = typeof b[4] === 'number' ? b[4] : -1;
        return y - x;
      });
      body += buildDashboardHtml_(headers, rows, cfg);
    }
  } catch (e) {
    body += '<p>Dashboard render failed: ' + e.message + '</p>';
  }
  const logHtml = '<h3 style="font-family:Arial,sans-serif;margin-top:24px;">Trace</h3>' +
    '<pre style="font-family:Menlo,monospace;font-size:11px;background:#f6f6f6;padding:10px;border:1px solid #ddd;white-space:pre-wrap;">' +
    __debugBuf.map(l => l.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')).join('\n') +
    '</pre>';
  const dbgSubject = '[DEBUG] ' + (cfg.emailSubject || 'GHIN Dashboard') + ' — ' +
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm') +
    (err ? ' — FAILED' : '');
  GmailApp.sendEmail(me, dbgSubject,
    'Open in an HTML client.',
    { htmlBody: body + logHtml, name: 'GHIN Club Monitor (debug)' });
  __debugActive = false;
  __debugBuf = [];
  if (err) throw err;
}

function login_(cfg) {
  if (!cfg.email) throw new Error('Config!email is empty');
  if (!cfg.password) throw new Error('Config!password is empty');
  if (!cfg.staticToken || cfg.staticToken === 'PASTE_GHIN_BEARER_TOKEN_HERE') {
    throw new Error('Config!static_token is empty or placeholder — capture from ghin.com DevTools');
  }
  const res = UrlFetchApp.fetch(GHIN_BASE + '/golfer_login.json', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + cfg.staticToken },
    payload: JSON.stringify({
      user: { email_or_ghin: cfg.email, password: cfg.password, remember_me: 'true' },
      token: 'aki', source: 'GHINcom',
    }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  const body = res.getContentText();
  log_('login_ HTTP ' + code + ', body[0:300]: ' + body.slice(0, 300));
  if (code >= 300) {
    throw new Error('Login failed (' + code + '): ' + body.slice(0, 200));
  }
  const j = JSON.parse(body);
  const tok = j.golfer_user && j.golfer_user.golfer_user_token;
  if (!tok) throw new Error('Login response missing golfer_user_token; keys: ' + Object.keys(j).join(','));
  return tok;
}

function fetchScores_(ghin, n, userToken, staticToken, days) {
  const url = GHIN_BASE + '/golfers/' + encodeURIComponent(ghin) +
              '/scores.json?source=GHINcom&statuses=Validated&from_date_played=' +
              isoDaysAgo_(days || 365) + '&page=1&per_page=' + n;
  const res = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + (userToken || staticToken) },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() >= 300) {
    throw new Error('Scores fetch failed (' + res.getResponseCode() + ')');
  }
  const j = JSON.parse(res.getContentText());
  const recent = (j.recent_scores && j.recent_scores.scores) || [];
  const revision = (j.revision_scores && j.revision_scores.scores) || [];
  const raw = recent.concat(revision);
  if (__debugActive && raw.length && !__debugSampledScore) {
    __debugSampledScore = true;
    log_('SAMPLE response top-level keys: ' + Object.keys(j).join(', '));
    log_('SAMPLE score[0] keys: ' + Object.keys(raw[0]).join(', '));
    log_('SAMPLE score[0] hi-related: ' + JSON.stringify(
      Object.keys(raw[0]).filter(k => /hi|index|hand/i.test(k))
        .reduce((a, k) => { a[k] = raw[0][k]; return a; }, {})));
    log_('SAMPLE holes info (first 5): ' + JSON.stringify(
      raw.slice(0, 5).map(s => ({
        holes: s.number_of_holes,
        played: s.number_of_played_holes,
        to_par: s.to_par_display_value,
        ch: s.course_handicap
      }))));
  }
  return raw.map(s => ({
    played_at: s.played_at,
    adjusted_gross_score: s.adjusted_gross_score,
    differential: s.differential,
    course_name: s.course_name,
    tee_name: s.tee_name,
    is_home: !!s.posted_on_home_course,
    posted_at: s.posted_at || s.created_at,
    hi_display: s.handicap_index_display,
    to_par: s.to_par_display_value,
    course_handicap: s.course_handicap,
    holes: Number(s.number_of_holes) || 18,
    holes_played: Number(s.number_of_played_holes) || Number(s.number_of_holes) || 18,
  }));
}

function lastPlayed_(scores) {
  return scores.reduce((a, s) => {
    const d = new Date(s.played_at);
    return isNaN(d) || (a && a >= d) ? a : d;
  }, null);
}

function computeStats_(m, scores, now) {
  if (!scores.length) {
    return [m.name, m.ghin, '', '', '', 0, 0, '', '', 'No scores in last year', ''];
  }
  const sorted = scores.slice().sort((a, b) => new Date(b.played_at) - new Date(a.played_at));
  const last = new Date(sorted[0].played_at);
  const daysSince = Math.floor((now - last) / 86400000);

  const within = (days) => sorted.filter(s => (now - new Date(s.played_at)) / 86400000 <= days);
  const last30 = within(30).length;
  const last90 = within(90).length;

  let avgGap = '';
  if (sorted.length >= 2) {
    const gaps = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      gaps.push((new Date(sorted[i].played_at) - new Date(sorted[i + 1].played_at)) / 86400000);
    }
    avgGap = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length);
  }

  const homeCt = sorted.filter(s => s.is_home).length;
  const homePct = Math.round((homeCt / sorted.length) * 100);

  let status = 'OK';
  if (daysSince > 60) status = 'Inactive';
  else if (daysSince > 30) status = 'Slow';
  if (sorted.length >= 5 && homePct < 20) status = 'Mostly away — check';

  const hi = sorted[0].hi_display || '';
  const toParStr = sorted
    .filter(s => s.holes_played === 18)
    .slice(0, 5)
    .map(s => {
      const gross = parseToPar_(s.to_par);
      const ch = parseInt(s.course_handicap, 10);
      if (gross === null || isNaN(ch)) return s.to_par || '';
      return formatToPar_(gross - ch) + ' (' + ch + ')';
    })
    .filter(Boolean)
    .join(', ');
  return [m.name, m.ghin, hi, formatDate_(last), daysSince, last30, last90, avgGap, homePct, status, toParStr];
}

function formatToPar_(v) {
  if (v === 0) return 'E';
  return v > 0 ? '+' + v : String(v);
}
function parseToPar_(t) {
  if (!t) return null;
  t = String(t).trim().replace(/\s*\([^)]*\)$/, '');
  if (t === 'E') return 0;
  const m = t.match(/^([+-])(\d+)$/);
  if (!m) return null;
  return parseInt(m[2], 10) * (m[1] === '-' ? -1 : 1);
}
function hasExceptional_(text, threshold) {
  if (!text) return false;
  const t0 = (threshold === undefined || threshold === null) ? -5 : threshold;
  return String(text).split(/,\s*/).some(t => {
    const v = parseToPar_(t);
    return v !== null && v <= t0;
  });
}
function applyToParBackgrounds_(ss, dashRows, threshold) {
  if (!dashRows.length) return;
  const sh = ss.getSheetByName('Dashboard');
  // Ensure header exists for col 11
  const hdrCell = sh.getRange(1, 11);
  hdrCell.setValue('Last 5 Net Scores').setFontWeight('bold');
  const bgs = dashRows.map(r => [hasExceptional_(r[10], threshold) ? '#fff2cc' : '#ffffff']);
  sh.getRange(2, 11, bgs.length, 1).setBackgrounds(bgs);
}

function formatDashboard_(ss) {
  const sh = ss.getSheetByName('Dashboard');
  const last = sh.getLastRow();
  if (last < 2) return;
  const range = sh.getRange(2, 5, last - 1, 1); // Days Since column
  const rules = [
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThan(60)
      .setBackground('#f4cccc').setRanges([range]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberBetween(31, 60)
      .setBackground('#fff2cc').setRanges([range]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberLessThanOrEqualTo(30)
      .setBackground('#d9ead3').setRanges([range]).build(),
  ];
  sh.setConditionalFormatRules(rules);
  sh.setFrozenRows(1);
  sh.autoResizeColumns(1, 10);
}

function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'refreshAll') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('refreshAll').timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(5).create();
  SpreadsheetApp.getUi().alert('Weekly refresh installed (runs Mondays ~5 AM).');
}

// ---------- helpers ----------
function ensureSheet_(ss, name, header) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) sh.getRange(1, 1, header.length, header[0].length).setValues(header);
}
function readConfig_(ss) {
  const sh = ss.getSheetByName('Config');
  const last = sh.getLastRow();
  const v = last >= 2 ? sh.getRange(2, 1, last - 1, 2).getValues() : [];
  const map = {}; v.forEach(r => { if (r[0]) map[r[0]] = r[1]; });
  return {
    email: map.email, password: map.password,
    staticToken: map.static_token || DEFAULT_STATIC_TOKEN,
    lookbackDays: Number(map.lookback_days) || 90,
    scoresPerGolfer: Number(map.scores_per_golfer) || 20,
    emailRecipients: map.email_recipients || '',
    emailSubject: map.email_subject || 'GHIN Club Posting Dashboard',
    emailSendOnRefresh: map.email_send_on_refresh,
    exceptionalThreshold: map.exceptional_threshold !== '' && map.exceptional_threshold !== undefined ? Number(map.exceptional_threshold) : -5,
    pausedUntil: parseConfigDate_(map.paused_until),
    inactiveSeasonStart: parseMonthDay_(map.inactive_season_start),
    inactiveSeasonEnd: parseMonthDay_(map.inactive_season_end),
  };
}
function parseConfigDate_(v) {
  if (!v) return null;
  if (v instanceof Date) return v;
  const m = String(v).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
// Returns [month, day] from 'MM-dd' text, or from a Date if Sheets auto-converted it.
function parseMonthDay_(v) {
  if (!v) return null;
  if (v instanceof Date) return [v.getMonth() + 1, v.getDate()];
  const m = String(v).trim().match(/^(\d{1,2})[-\/](\d{1,2})$/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}
// Start is inclusive, end is exclusive (posting is active again on the end date).
// Handles windows that wrap the new year, e.g. 11-15 → 03-01.
function inInactiveSeason_(d, start, end) {
  if (!start || !end) return false;
  const md = (d.getMonth() + 1) * 100 + d.getDate();
  const s = start[0] * 100 + start[1], e = end[0] * 100 + end[1];
  return s <= e ? (md >= s && md < e) : (md >= s || md < e);
}
function ensureConfigKeys_(ss, kvs) {
  const sh = ss.getSheetByName('Config');
  const last = sh.getLastRow();
  const existing = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getValues().map(r => r[0]) : [];
  const missing = kvs.filter(([k]) => existing.indexOf(k) < 0);
  if (missing.length) {
    sh.getRange(sh.getLastRow() + 1, 1, missing.length, 2).setValues(missing);
  }
}
function readRoster_(ss) {
  const sh = ss.getSheetByName('Roster');
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, 2).getValues()
    .filter(r => r[0]).map(r => ({ ghin: String(r[0]).trim(), name: r[1] }));
}
function writeBlock_(ss, name, startRow, rows, cols) {
  const sh = ss.getSheetByName(name);
  if (sh.getLastRow() >= startRow) {
    sh.getRange(startRow, 1, sh.getLastRow() - startRow + 1, cols).clearContent();
  }
  if (rows.length) sh.getRange(startRow, 1, rows.length, cols).setValues(rows);
}
function isoDaysAgo_(d) {
  const t = new Date(); t.setDate(t.getDate() - d);
  return Utilities.formatDate(t, 'UTC', 'yyyy-MM-dd');
}
function formatDate_(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function debugGhin() {
  const ss = SpreadsheetApp.getActive();
  const cfg = readConfig_(ss);
  const log = (s) => console.log(s);

  log('1) Config:');
  log('   email: ' + (cfg.email || '(empty)'));
  log('   password: ' + (cfg.password ? '***set***' : '(empty)'));
  log('   static_token length: ' + (cfg.staticToken ? cfg.staticToken.length : 0));

  log('2) Login attempt...');
  let token;
  try {
    const res = UrlFetchApp.fetch(GHIN_BASE + '/golfer_login.json', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + cfg.staticToken },
      payload: JSON.stringify({
        user: { email_or_ghin: cfg.email, password: cfg.password, remember_me: 'true' },
        token: 'aki', source: 'GHINcom',
      }),
      muteHttpExceptions: true,
    });
    log('   HTTP ' + res.getResponseCode());
    const body = res.getContentText();
    log('   body (first 400): ' + body.slice(0, 400));
    if (res.getResponseCode() < 300) {
      const j = JSON.parse(body);
      token = j.golfer_user && j.golfer_user.golfer_user_token;
      log('   golfer_user_token: ' + (token ? token.slice(0, 20) + '...' : 'MISSING'));
      log('   top-level keys: ' + Object.keys(j).join(', '));
    }
  } catch (e) {
    log('   EXCEPTION: ' + e.message);
    return;
  }

  const roster = readRoster_(ss);
  log('3) Roster size: ' + roster.length);
  if (!roster.length) { log('   ROSTER EMPTY — add GHIN# + Name rows'); return; }
  const ghin = roster[0].ghin;
  log('   testing first golfer: ' + ghin);

  log('4) Scores fetch...');
  try {
    const url = GHIN_BASE + '/golfers/' + encodeURIComponent(ghin) +
                '/scores.json?source=GHINcom&statuses=Validated&from_date_played=' +
                isoDaysAgo_(365) + '&page=1&per_page=20';
    const res = UrlFetchApp.fetch(url, {
      headers: { Authorization: 'Bearer ' + (token || cfg.staticToken) },
      muteHttpExceptions: true,
    });
    log('   HTTP ' + res.getResponseCode());
    const body = res.getContentText();
    log('   body (first 800): ' + body.slice(0, 800));
    if (res.getResponseCode() < 300) {
      const j = JSON.parse(body);
      log('   top-level keys: ' + Object.keys(j).join(', '));
      const recent = (j.recent_scores && j.recent_scores.scores) || [];
      const revision = (j.revision_scores && j.revision_scores.scores) || [];
      log('   recent_scores.scores: ' + recent.length);
      log('   revision_scores.scores: ' + revision.length);
      log('   9_hole_score: ' + JSON.stringify(j['9_hole_score']).slice(0, 200));
      log('   score_history_stats: ' + JSON.stringify(j.score_history_stats).slice(0, 300));
      const all = recent.concat(revision);
      if (all.length) {
        log('   first score keys: ' + Object.keys(all[0]).join(', '));
        log('   played_at values: ' + all.map(s => s.played_at).join(', '));
      }
    }
  } catch (e) {
    log('   EXCEPTION: ' + e.message);
  }
}

// ---------- email ----------
function emailDashboard() {
  const ss = SpreadsheetApp.getActive();
  const cfg = readConfig_(ss);
  if (!cfg.emailRecipients) {
    SpreadsheetApp.getUi().alert('No recipients. Set Config!email_recipients (comma-separated).');
    return;
  }
  sendDashboardEmail_(ss, cfg);
  ss.toast('Email sent to ' + cfg.emailRecipients, 'GHIN', 5);
}

// testTo: if set, send only to this address with a [TEST] subject instead of
// the configured recipients.
function sendDashboardEmail_(ss, cfg, testTo) {
  const sh = ss.getSheetByName('Dashboard');
  const last = sh.getLastRow();
  if (last < 2) throw new Error('Dashboard is empty — run Refresh first.');
  const headers = sh.getRange(1, 1, 1, 11).getValues()[0];
  const rows = sh.getRange(2, 1, last - 1, 11).getValues();

  // Sort by Days Since desc (worst posters first); blanks last.
  rows.sort((a, b) => {
    const x = typeof a[4] === 'number' ? a[4] : -1;
    const y = typeof b[4] === 'number' ? b[4] : -1;
    return y - x;
  });

  const html = buildDashboardHtml_(headers, rows, cfg);
  const recipients = testTo ||
    cfg.emailRecipients.split(/[,;]+/).map(s => s.trim()).filter(Boolean).join(',');
  const subject = (testTo ? '[TEST] ' : '') + cfg.emailSubject + ' — ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  GmailApp.sendEmail(recipients, subject,
    'Open this email in an HTML-capable client to see the dashboard.',
    { htmlBody: html, name: 'GHIN Club Monitor' });
}

function buildDashboardHtml_(headers, rows, cfg) {
  const bgFor = (days) => {
    if (typeof days !== 'number') return '#ffffff';
    if (days > 60) return '#f4cccc';
    if (days > 30) return '#fff2cc';
    return '#d9ead3';
  };
  const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const th = headers.map(h => '<th style="padding:6px 10px;border:1px solid #ccc;background:#eee;text-align:left;font-family:Arial,sans-serif;font-size:13px;">' + esc(h) + '</th>').join('');
  const threshold = (cfg.exceptionalThreshold === undefined || cfg.exceptionalThreshold === null) ? -5 : cfg.exceptionalThreshold;
  const renderToPar = (text) => {
    if (!text) return '';
    return String(text).split(/,\s*/).map(t => {
      const v = parseToPar_(t);
      if (v !== null && v <= threshold) {
        return '<span style="background:#fff2cc;padding:1px 5px;border-radius:3px;font-weight:600;">' + esc(t) + '</span>';
      }
      return esc(t);
    }).join(', ');
  };
  const tr = rows.map(r => {
    const days = r[4];
    const bg = bgFor(days);
    const tds = r.map((c, i) => {
      const cellBg = i === 4 ? bg : '#ffffff';
      if (i === 10) {
        return '<td style="padding:6px 10px;border:1px solid #ccc;background:#ffffff;font-family:Arial,sans-serif;font-size:13px;">' + renderToPar(c) + '</td>';
      }
      const val = (c instanceof Date) ? Utilities.formatDate(c, Session.getScriptTimeZone(), 'yyyy-MM-dd') : c;
      return '<td style="padding:6px 10px;border:1px solid #ccc;background:' + cellBg + ';font-family:Arial,sans-serif;font-size:13px;">' + esc(val) + '</td>';
    }).join('');
    return '<tr>' + tds + '</tr>';
  }).join('');

  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'EEEE, MMM d, yyyy');
  const sheetUrl = SpreadsheetApp.getActive().getUrl();

  // Summary stats across all rows
  const total = rows.length;
  let active = 0, slow = 0, inactive = 0, noData = 0, posts30Sum = 0, posts30N = 0;
  rows.forEach(r => {
    const d = r[4];
    if (typeof d !== 'number') { noData++; }
    else if (d <= 30) active++;
    else if (d <= 60) slow++;
    else inactive++;
    if (typeof r[5] === 'number') { posts30Sum += r[5]; posts30N++; }
  });
  const avg30 = posts30N ? (posts30Sum / posts30N).toFixed(1) : '—';
  const pill = (label, count, color) =>
    '<span style="display:inline-block;padding:4px 10px;margin-right:6px;border-radius:12px;background:' +
    color + ';color:#222;font-size:12px;font-weight:600;">' + label + ': ' + count + '</span>';
  const summary =
    '<div style="margin:10px 0 14px 0;">' +
    pill('Active (&le;30d)', active, '#d9ead3') +
    pill('Slow (31-60d)', slow, '#fff2cc') +
    pill('Inactive (&gt;60d)', inactive, '#f4cccc') +
    (noData ? pill('No data', noData, '#e0e0e0') : '') +
    '<span style="display:inline-block;padding:4px 10px;margin-left:6px;color:#555;font-size:12px;">' +
    'Avg posts/golfer in last 30d: <b>' + avg30 + '</b> &middot; Total: <b>' + total + '</b></span>' +
    '</div>';

  return [
    '<div style="font-family:Arial,sans-serif;color:#222;">',
    '<h2 style="margin:0 0 8px 0;">GHIN Club Posting Dashboard</h2>',
    '<div style="color:#666;font-size:12px;margin-bottom:6px;">' + today + ' &middot; sorted by days since last post (worst first)</div>',
    summary,
    '<table style="border-collapse:collapse;border:1px solid #ccc;">',
    '<thead><tr>' + th + '</tr></thead>',
    '<tbody>' + tr + '</tbody>',
    '</table>',
    '<p style="font-size:12px;color:#666;margin-top:14px;">',
    '<a href="' + sheetUrl + '">Open the full sheet</a> for raw scores and history.',
    '</p>',
    '</div>',
  ].join('');
}
