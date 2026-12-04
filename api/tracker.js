import { Redis } from '@upstash/redis';
import { lockKey, authorize, isTeamRequest, safeEqual } from '../lib/tracker-lock.js';
const redis = Redis.fromEnv();
// -------------------------------------------------------------
// ALLOWED_KEYS - add a new entry here every time a tracker is
// deployed. Trackers will fail safe (404) if their key isn't
// in this list, which stops typos from corrupting shared state.
//
// WRITES: when the TRACKER_WRITE_TOKEN env var is set in Vercel,
// every POST must carry that token (header `X-Tracker-Token`,
// or `token` in the JSON body for older form-style posts).
// While the env var is unset the API behaves exactly as before
// (open writes, with a console.warn) - set the env var only
// AFTER every tracker/portal frontend has been updated to send
// the token, so live saves never break mid-rollout.
// -------------------------------------------------------------
export const ALLOWED_KEYS = [
  'raiz-tracker-v1',
  'huuuge-tracker-v1',
  'cirqul-tracker-v1',
  'education-perfect-tracker-v1',
  'spartans-tracker-v1',
  'donkey-republic-tracker-v1',
  'bts-tracker-v1',
  'aftership-tracker-v1',
  'bts-usa-june-tracker-v1',
  'hero-tolk-tracker-v1',
  'bts-usa-tracker-v1',
  'yfood-tracker-v1',
  'flkitover-tracker-v1',
  'client-portal-v1',                // <- Client Onboarding/Offboarding Portal (whole-portal state)
  'thegivingmovement-tracker-v1',    // <- The Giving Movement project tracker
  'gps-insight-tracker-v1',          // <- GPS Insight project tracker
  'cronos-tracker-v1',
  'tulka-tracker-v1',
  'sabel-weekly-notes-v1',
  'sabel-golive-overrides-v1',
  'positive-salary-packaging-tracker-v1',
  'sabel-weekly-updates-v1',
  'soundingboard-tracker-v1',
  'sabel-client-info-v1',
  'eugenelabs-tracker-v1',
  'sabel-hours-v1',                  // <- internal hours tracker + menu bar widget
  'synchronest-tracker-v1',
  'sabel-allhands-v1',                // <- Call capture, shared across the team
  'clevercards-tracker-v1',
  'cheekykiwitravel-tracker-v1',
  'shiftmove-tracker-v1',
  'sabel-migration-watch-v1',   // <- Nikki's internal migration desk
  'sabel-kickoff-v1',
  'richard-board-v1',
  'skycity-tracker-v1',
  'migration-intake-clevercards-v1',
  'migration-intake-soundingboard-v1',
  'released-remediation-tracker-v1',
  'migration-intake-shiftmove-v1',
  'readiness-inputs-v1',
  'migration-intake-democo-v1',
  'elmo-tracker-v1',
  'sabel-clientmeta-v1',
  'migration-intake-elmo-v1',
  'democo-tracker-v1',
  'readiness-elmo-v1',
  'sabel-tasklist-v1',
  'readiness-skycity-v1',
  'migration-intake-yfood-v1',
  'cookaborough-tracker-v1',
  'readiness-cookaborough-v1',
  'rms-tracker-v1',
  'readiness-rms-v1',
  'migration-intake-rms-v1',
  'smokeball-tracker-v1',
  'readiness-smokeball-v1',
  'migration-intake-smokeball-v1',
  'kinatico-tracker-v1',
  'readiness-kinatico-v1',
  'smokeball-archie-tracker-v1',
  'readiness-smokeball-archie-v1',
  'fsa-tracker-v1', // Fire and Safety Australia RFI form (no tracker yet)
  'sabel-allotments-v1',            // <- internal per-task hour allotments (work ledger -> Task Hub, monthly close). Team-only lock, never a client token
];

// -------------------------------------------------------------
// SLACK NOTIFICATIONS (optional).
//
// On each save we diff the incoming state against what is currently
// stored, BEFORE writing it. Any CLIENT task that has just flipped to
// Complete triggers one Slack message. Detection is server-side, so
// there is exactly one notification per real event no matter how many
// people have the tracker open, and nothing is exposed in the
// client-facing HTML.
//
// Only fires for trackers whose payload uses the { statuses, buildV,
// taskData } shape with `-c-` client task ids. Trackers with any other
// payload shape (e.g. FlkitOver's { phases, colWidths }) never match and
// are unaffected.
//
// Set SLACK_WEBHOOK_URL in Vercel env vars to enable. Without it, saves
// behave exactly as before. Notification failures never block a save.
// -------------------------------------------------------------
const SLACK = process.env.SLACK_WEBHOOK_URL;

// Newly-Complete CLIENT tasks between the stored state and the incoming
// save. Skips first-ever saves and rebuilds (different buildV), where a
// diff would be meaningless or would mass-fire.
function clientCompletions(oldP, newP) {
  if (!oldP || !newP || typeof oldP !== 'object' || typeof newP !== 'object') return [];
  if (!oldP.statuses || !newP.statuses) return [];
  if (oldP.buildV !== newP.buildV) return [];
  const out = [];
  for (const cid of Object.keys(newP.statuses)) {
    if (!cid.includes('-c-')) continue; // client tasks only
    if (newP.statuses[cid] === 'Complete' && oldP.statuses[cid] !== undefined && oldP.statuses[cid] !== 'Complete') {
      const m = cid.match(/^(.*)-c-(\d+)$/);
      let title = cid, owner = '', week = '', pillar = m ? m[1] : '';
      if (m && newP.taskData && newP.taskData[m[1]] && Array.isArray(newP.taskData[m[1]].client)) {
        const t = newP.taskData[m[1]].client[parseInt(m[2], 10)];
        if (t) {
          title = t.t || title;
          owner = t.o || '';
          week = t.week ? ('Week ' + t.week + (t.wkEnd ? '-' + t.wkEnd : '')) : '';
        }
      }
      out.push({ pillar, title, owner, week });
    }
  }
  return out;
}

async function notifySlack(key, items) {
  if (!SLACK || !items.length) return;
  const lines = items.map(i =>
    `:white_check_mark: *${i.owner || 'Client'}* completed: "${i.title}"` +
    (i.week ? ` | ${i.week}` : '') + (i.pillar ? ` | ${i.pillar}` : ''));
  const text = `Client progress on \`${key}\`:\n` + lines.join('\n');
  try {
    await fetch(SLACK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    });
  } catch (e) { /* notifications must never block saves */ }
}

// -------------------------------------------------------------
// MIGRATION INTAKE SUBMISSIONS (optional).
//
// The migration intake forms save their whole state to a
// `migration-intake-<client>-v1` key on every change. Pressing Submit
// stamps F.__submitted. When a save carries a __submitted stamp that
// differs from the stored one, send ONE Slack message and ONE email.
// Later autosaves keep the same stamp, so they never re-notify. Pressing
// Submit again stamps a new time and notifies again, marked "resubmitted".
//
// Env vars (all optional, both channels are best effort):
//   INTAKE_SLACK_WEBHOOK_URL  Slack incoming webhook for these alerts.
//                             Falls back to SLACK_WEBHOOK_URL.
//   RESEND_API_KEY            already used by readiness.js / quote-notify.js
//   INTAKE_NOTIFY_EMAIL       comma-separated recipients.
//                             Falls back to NOTIFY_EMAIL, then admin@sabelcustomersuccess.com
//   RESEND_FROM / NOTIFY_FROM verified Resend sender, as in the other routes
// -------------------------------------------------------------
const INTAKE_SLACK = process.env.INTAKE_SLACK_WEBHOOK_URL || process.env.SLACK_WEBHOOK_URL;
const RESEND_KEY = process.env.RESEND_API_KEY;
const INTAKE_TO = (process.env.INTAKE_NOTIFY_EMAIL || process.env.NOTIFY_EMAIL || 'admin@sabelcustomersuccess.com')
  .split(',').map(s => s.trim()).filter(Boolean);
const INTAKE_FROM = process.env.RESEND_FROM
  || (process.env.NOTIFY_FROM ? `Sabel Forms <${process.env.NOTIFY_FROM}>` : 'Sabel Forms <onboarding@resend.dev>');
const PAGES = 'https://sabel-intercom.github.io/Intake-forms/';
// Client-specific copies of the form. Anything not listed opens the master with ?client=.
const INTAKE_PAGES = {
  clevercards: 'SabelMigrationIntake_CleverCards.html',
  soundingboard: 'SabelMigrationIntake_SoundingBoard.html',
};

// Request-for-information forms published as a client's own hub page.
const RFI_KEYS = {
  'fsa-tracker-v1': { client: 'Fire and Safety Australia',
    page: 'https://hubs.sabelcustomersuccess.com/SabelKickoff_FireAndSafetyAustralia#admin' },
};
const slackText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function intakeSubmission(key, prev, next) {
  const m = /^migration-intake-([a-z0-9-]+)-v1$/.exec(key);
  const rfi = Object.hasOwn(RFI_KEYS, key) ? RFI_KEYS[key] : null;
  if ((!m && !rfi) || !next || typeof next !== 'object' || !next.F) return null;
  const stamp = next.F.__submitted;
  if (!stamp) return null;
  const before = prev && typeof prev === 'object' && prev.F ? prev.F.__submitted : undefined;
  if (before === stamp) return null;
  if (rfi) {
    return { slug: key, stamp, resubmitted: Boolean(before), F: next.F, T: next.T || {},
      page: rfi.page, client: rfi.client, rfi: true };
  }
  const slug = m[1];
  const page = INTAKE_PAGES[slug] ? `${PAGES}${INTAKE_PAGES[slug]}#admin` : `${PAGES}SabelMigrationIntake.html?client=${slug}#admin`;
  return { slug, stamp, resubmitted: Boolean(before), F: next.F, T: next.T || {}, page };
}

async function notifyIntake(key, s) {
  if (!s) return;
  const F = s.F;
  const client = s.client || F.client || s.slug;
  const kind = s.rfi ? 'Request for information' : 'Migration intake';
  const people = s.rfi && Array.isArray(s.T.contributors) ? s.T.contributors.filter(p => p && p.name) : [];
  const owner = s.rfi
    ? people.map(p => p.name + (p.email ? ` (${p.email})` : '')).join(', ')
    : [F.co_name, F.co_email ? `<${F.co_email}>` : ''].filter(Boolean).join(' ');
  const ownerLabel = s.rfi ? 'Contributors' : 'Client owner';
  const when = new Date(s.stamp).toUTCString();
  const verb = s.resubmitted ? 'resubmitted' : 'submitted';
  const rows = Object.entries(s.T).map(([k, v]) => `${k} ${Array.isArray(v) ? v.length : 0}`).join(' | ');

  if (INTAKE_SLACK) {
    const text = `:inbox_tray: *${kind} ${verb}: ${client}*\n` +
      (owner ? `${ownerLabel}: ${s.rfi ? slackText(owner) : owner}\n` : '') +
      (F.target_golive ? `Target go-live: ${F.target_golive}\n` : '') +
      `Submitted ${when}\n<${s.page}|Open the form and export the answers>`;
    try {
      await fetch(INTAKE_SLACK, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, unfurl_links: false }) });
    } catch (e) { /* notifications must never block saves */ }
  }

  if (RESEND_KEY) {
    const answers = Object.keys(F)
      .filter(k => !k.startsWith('__') && F[k] !== '' && F[k] !== false && F[k] != null)
      .map(k => `  ${k}: ${F[k] === true ? 'Yes' : F[k]}`).join('\n');
    const text =
`${client} has ${verb} their ${kind.toLowerCase()} form.

${ownerLabel}:   ${owner || '(not given)'}${s.rfi ? '' : `
Target go-live: ${F.target_golive || '(not given)'}`}
Submitted:      ${when}
${s.rfi ? 'Table rows:  ' : 'Mapping rows:'}   ${rows || 'none'}

Open the form to export the full answers (Excel, CSV or JSON):
${s.page}

Raw answers (field ids):
${answers || '  (none)'}
`;
    try {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: INTAKE_FROM, to: INTAKE_TO,
          reply_to: F.co_email || undefined,
          subject: `${kind} ${verb}: ${client}`, text
        })
      });
    } catch (e) { /* notifications must never block saves */ }
  }
}

// -------------------------------------------------------------
// STALE-BUILD GUARD.
//
// Every tracker page stamps its build (BUILD_V, a YYYYMMDDHHMM number)
// into the state it saves. A page from an older build throws the saved
// state away on load and shows its own built-in plan, so its next
// autosave would replace the live plan with an out-of-date one, with no
// conflict prompt. That is how Shiftmove lost its two-cutover dates on
// 30 Sep 2026 (an old copy opened from Drive).
//
// So: refuse a save whose buildV is OLDER than the one already stored.
// Same build or newer saves as before. States without a numeric buildV
// on either side (legacy trackers, portal, forms, hours) are untouched.
// To roll a tracker back to an older build on purpose, clear or re-save
// its state from the newer page first.
// -------------------------------------------------------------
function staleBuild(prev, next) {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return false;
  const a = Number(prev.buildV), b = Number(next.buildV);
  if (prev.buildV === undefined || next.buildV === undefined) return false;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return b < a;
}

// -------------------------------------------------------------
// KICK-OFF SECURITY (3 Nov 2026).
// Each client's kick-off form saves to its own key with a random part, so
// keys are NOT listed in this public file. TEAM_ONLY_KEYS cannot be read or
// written without the team passcode: if KICKOFF_TEAM_TOKEN is not set in
// Vercel they are refused for everyone, never left open.
// -------------------------------------------------------------
export const KICKOFF_CLIENT_KEY = /^kickoff-[a-z0-9-]{1,60}-[a-f0-9]{16}-v1$/;
const TEAM_ONLY_KEYS = ['sabel-kickoff-v1'];

// -------------------------------------------------------------
// PER-KEY LOCK (8 Nov 2026). See lib/tracker-lock.js.
// If `lock:<key>` exists in Redis, every GET and POST on <key> must carry
// the team passcode (X-Team-Token) or that key's client token
// (X-Client-Token). Keys with no lock behave exactly as before. Locks are
// set and cleared through /api/tracker-lock, team passcode only.
// -------------------------------------------------------------
export function isAllowedKey(key) {
  return ALLOWED_KEYS.includes(key) || KICKOFF_CLIENT_KEY.test(key) || READINESS_INPUTS_CLIENT_KEY.test(key);
}

// -------------------------------------------------------------
// READINESS INPUTS, ONE KEY PER CLIENT (10 Nov 2026).
// `readiness-inputs-<slug>-v1` holds one client's project inputs list and
// confirmed access rows for the readiness form. <slug> is the same slug as
// in that client's form key `readiness-<slug>-v1`. Matched by pattern, so a
// new client needs no change here.
//   READ:  follows the per-key lock like any other key.
//   WRITE: team passcode only, locked or not. Only Sabel's internal pages
//          and scripts publish these; a client token can read its own key
//          but never write it.
// The combined key `readiness-inputs-v1` stays in ALLOWED_KEYS and is not
// matched by this pattern.
// -------------------------------------------------------------
export const READINESS_INPUTS_CLIENT_KEY = /^readiness-inputs-[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?-v1$/;

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Tracker-Token, X-Team-Token, X-Client-Token');
  if (req.method === 'OPTIONS') return res.status(200).end();
  // Accept the key from the query string (?key=) OR the POST body {key},
  // so both the older and newer tracker styles work.
  const body = req.body || {};
  const key = req.query.key || body.key;
  if (!key) {
    return res.status(400).json({ ok: false, error: 'Missing key (query ?key= or body { key })' });
  }
  if (!isAllowedKey(key)) {
    return res.status(404).json({ ok: false, error: `Unknown tracker key: ${key}` });
  }
  if (TEAM_ONLY_KEYS.includes(key) && !isTeamRequest(req)) {
    return res.status(401).json({ ok: false, error: 'Team passcode required' });
  }
  // Lock check. A Redis failure here fails CLOSED: we never serve a key we
  // could not confirm is unlocked.
  let auth;
  try {
    const lock = await redis.get(lockKey(key));
    auth = authorize({ lock, req });
  } catch (err) {
    console.error('tracker: lock lookup failed:', err);
    return res.status(503).json({ ok: false, error: 'Could not check hub access. Try again.' });
  }
  if (!auth.allowed) {
    console.warn(`tracker: refused "${key}" (${auth.reason})`);
    return res.status(401).json({ ok: false, locked: true, error: 'This hub is locked. Open it from its live link.' });
  }
  if (req.method === 'POST' && READINESS_INPUTS_CLIENT_KEY.test(key) && !isTeamRequest(req)) {
    console.warn(`tracker: refused write to "${key}" (team only)`);
    return res.status(401).json({ ok: false, error: 'Team passcode required' });
  }
  if (req.method === 'GET') {
    try {
      const data = await redis.get(key);
      // Return the state under BOTH `data` (object - read by the dashboard and
      // newer trackers) and `value` (JSON string - read by V2 skill trackers),
      // so every frontend can load regardless of which field it expects.
      return res.status(200).json({
        ok: true,
        data: data ?? null,
        value: data == null ? null : JSON.stringify(data),
      });
    } catch (err) {
      console.error('Redis GET error:', err);
      return res.status(500).json({ ok: false, error: 'server error' });
    }
  }
  if (req.method === 'POST') {
    try {
      // -- Write-token gate (zero-downtime rollout) --------------
      // Enforced ONLY when TRACKER_WRITE_TOKEN is set in the env.
      // Token is accepted from the X-Tracker-Token header (preferred)
      // or a `token` field in the JSON body (old-style form posts).
      const expectedToken = process.env.TRACKER_WRITE_TOKEN;
      const providedToken = req.headers['x-tracker-token'] || body.token;
      if (expectedToken) {
        if (!safeEqual(String(providedToken || ''), expectedToken)) {
          return res.status(401).json({ ok: false, error: 'Missing or invalid write token' });
        }
      } else {
        console.warn(
          `tracker: unauthenticated write to "${key}" - TRACKER_WRITE_TOKEN not set, write gate is OFF`
        );
      }
      // Accept the payload as { data } (newer trackers), { value } (V2 skill
      // trackers), OR the raw posted body itself (older trackers that POST their
      // whole state object directly, with the key in the query string). The raw
      // fallback strips the wrapper fields (key, token) so they never pollute
      // the stored state.
      let payload;
      if (body.data !== undefined) {
        payload = body.data;
      } else if (body.value !== undefined) {
        payload = body.value;
      } else {
        const { key: _k, token: _t, clientToken: _c, ...rest } = body;
        payload = Object.keys(rest).length ? rest : undefined;
      }
      // Reject empty saves: a POST of nothing/null must never overwrite state.
      if (payload === undefined || payload === null) {
        return res.status(400).json({ ok: false, error: 'No data provided (expected { data }, { value }, or a state body)' });
      }
      // If a JSON string was sent (some skill trackers send value as a string),
      // store the parsed object so the dashboard can read it directly.
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch (_) { /* keep as-is if not JSON */ }
      }
      // Diff BEFORE writing so we can detect newly-Complete client tasks.
      // Any failure here must never block the save.
      let notifyItems = [];
      let intake = null;
      let stale = null;
      try {
        const prev = await redis.get(key);
        if (staleBuild(prev, payload)) stale = { stored: prev.buildV, sent: payload.buildV };
        notifyItems = clientCompletions(prev, payload);
        intake = intakeSubmission(key, prev, payload);
      } catch (diffErr) {
        console.error('tracker: completion diff failed (save unaffected):', diffErr);
      }
      if (stale) {
        console.warn(`tracker: refused stale-build save to "${key}" (stored ${stale.stored}, sent ${stale.sent})`);
        return res.status(409).json({
          ok: false,
          error: `This copy of the tracker is out of date (build ${stale.sent}, live build ${stale.stored}). Nothing was saved. Open the tracker from its live link.`,
        });
      }
      await redis.set(key, payload);
      // Audit stamp - stored under a parallel meta:<key> so the tracker
      // payload shape (read back raw by every frontend) is never altered.
      // meta:* keys are not in ALLOWED_KEYS, so they are unreachable via this API.
      try {
        await redis.set(`meta:${key}`, {
          lastWrite: new Date().toISOString(),
          tokenPresent: Boolean(providedToken),
          via: auth.via,
        });
      } catch (metaErr) {
        console.error('Redis meta SET error (write itself succeeded):', metaErr);
      }
      // Fire Slack notifications AFTER the write is durable. Awaited because
      // serverless functions freeze after the response is sent.
      await notifySlack(key, notifyItems);
      await notifyIntake(key, intake);
      return res.status(200).json({ ok: true, notified: notifyItems.length, intakeSubmitted: Boolean(intake) });
    } catch (err) {
      console.error('Redis SET error:', err);
      return res.status(500).json({ ok: false, error: 'server error' });
    }
  }
  return res.status(405).json({ ok: false, error: 'Method not allowed' });
}
