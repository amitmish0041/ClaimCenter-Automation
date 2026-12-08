/**
 * helpers/oneInc/claimPicker.js
 * Chooses the existing ClaimCenter Cloud claim each OneInc scenario runs against. Every OneInc test design starts
 * with "create the policy in PolicyCenter and create a claim"; this suite satisfies that precondition with a real
 * existing claim of the right line/state instead (it never creates claims), and every result records which claim
 * it used.
 *
 * Candidates: claims the suite created (the shared claim pool, scripts/provisionOneIncClaims.js), then claims from the
 * SQL-extracted TEST claim list (helpers/smartComm/testDataService.js), filtered per profile. A claim that worked is
 * remembered and tried first next time. The pool and the remembered claims live on the TEAM SHARE
 * (<ONEINC_DIR>\AutomationResults\TestData) so every teammate uses the same claims; the claim list is read from
 * S:\Shared Folders\Policy Center Initiative\Quality Assurance\Amit\SmartComm\data unless SMARTCOMM_DATA_DIR says otherwise. Pin a claim per profile with
 * ONEINC_CLAIM_<PROFILE> (e.g. ONEINC_CLAIM_WC_PA=WC-PA-01-26-0748037).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const PROFILES = {
  AUTO_PA: { label: 'PA personal auto (vehicle exposure, open reserve)', lob: 'AUTO', state: 'PA', prefix: /^PA-PA-/, seed: ['PA-PA-01-26-0748059'] },
  AUTO_MI: { label: 'MI auto', lob: 'AUTO', state: 'MI', prefix: /^(PA|CA)-MI-/ },
  WC_PA: { label: 'PA workers comp', lob: 'WC', state: 'PA', prefix: /^WC-PA-/ },
  // HO cases name the insured Robert Charles (has e-mail + phone, so CPD.001 does not override the ClaimsPay defaults) and
  // the Secondary Named Insured David Thomas — both come from policy 1002228777, so fresh HO claims are filed on it
  // (fresh-data audit 2026-10-27: a random HO policy has neither, and those cases would fail on the data).
  PROP_PA: { label: 'PA homeowners / property', lob: 'PR', state: 'PA', prefix: /^HO-PA-/, policies: ['1002228777'] },
  // PA auto claim carrying two Lienholder/Mortgagee contacts and a loan on the vehicle (set up by claimCheck's
  // `lienholders` prepare). Pool only — an arbitrary claim from the test-data sheet has no lienholder.
  // PA homeowners claim with Lienholder/Mortgagee contacts and a mortgage on the fixed-property incident. Pool only.
  PROP_MORT: { label: 'PA homeowners with mortgagee + mortgage on the property', lob: 'PR', state: 'PA', prefix: /^HO-PA-/, poolOnly: true, fnolAs: 'PROP_PA', policies: ['1002228777'] },
  // Aged state claims for the date-of-loss rules (VBR.004 DE / VBR.005 + VBR.015 MD, user direction 2026-10-21: use
  // the Test Data sheet). New FNOL on a policy whose existing claim is at least minAgeYears old, loss = that DoL + 1.
  AUTO_DE_OLD: { label: 'DE personal auto, loss 2+ years ago (cause of loss LC50)', lob: 'AUTO', state: 'DE', prefix: /^PA-DE-/, poolOnly: true, minAgeYears: 2.05 },
  AUTO_MD_OLD: { label: 'MD personal auto, loss 3+ years ago (PIP / Med Pay exposure)', lob: 'AUTO', state: 'MD', prefix: /^PA-MD-/, poolOnly: true, minAgeYears: 3.05 },
  AUTO_LIEN: { label: 'PA personal auto with lienholders + vehicle loan', lob: 'AUTO', state: 'PA', prefix: /^PA-PA-/, poolOnly: true, fnolAs: 'AUTO_PA' },
};
// Declared test data (helpers/oneInc/testData.js) — built at claim creation, checked before cases run (2026-10-21).
// Lazy: testData requires this module.
Object.defineProperty(PROFILES.AUTO_LIEN, 'data', { enumerable: true, get: () => [require('./testData').D.lienholders({ kind: 'vehicle' })] });
Object.defineProperty(PROFILES.PROP_MORT, 'data', { enumerable: true, get: () => [require('./testData').D.lienholders({ kind: 'property' })] });


// Extension profiles (helpers/oneInc/profiles/*.js export { NAME: profile }). A profile may carry fnol: {...} (FNOL
// settings for scripts/provisionOneIncClaims.js) and prepare: '<module>.<fn>' (run by claimCheck in prepare mode).
{
  const dir = path.join(__dirname, 'profiles');
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js')).sort()) Object.assign(PROFILES, require(path.join(dir, f)));
}

const TIER = (process.env.CC_TIER || 'test').toLowerCase();
// Shared state on the team share (no per-machine paths): <ONEINC_RESULTS_DIR>TestData.
const STATE_DIR = path.join(require('./reportService').RESULTS_DIR, 'TestData');
const CACHE_FILE = path.join(STATE_DIR, `claims-${TIER}.json`);

function readCache() { try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (_) { return {}; } }
function remember(profile, claim) {
  const c = readCache();
  c[profile] = claim;
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(c, null, 2));
}
function forget(profile, claim) {
  const c = readCache();
  if (c[profile] === claim) { delete c[profile]; fs.writeFileSync(CACHE_FILE, JSON.stringify(c, null, 2)); }
}

let records = null;
function allRecords() {
  if (records) return records;
  // The TEST claim list lives on the team share; SmartCOMM's own default is a personal folder, so point it at V: for
  // OneInc runs unless the environment already says where it is.
  if (!process.env.SMARTCOMM_DATA_DIR) process.env.SMARTCOMM_DATA_DIR = path.join('S:', 'Shared Folders', 'Policy Center Initiative', 'Quality Assurance', 'Amit', 'SmartComm', 'data');
  try { records = require('../smartComm/testDataService').getAllRecords(); } catch (_) { records = []; }
  // The shared TEST claim list vanished from V: (folder emptied 2026-11-23 23:36, no backup) and every new-claim case was
  // BLOCKED with "no unused policy left". Fall back to the claims this suite filed itself (claim pool: claim, policy,
  // loss date per profile) so FNOL can still pick a known-good policy.
  if (!records.length) {
    try {
      const pool = readPool();
      for (const [prof, list] of Object.entries(pool)) {
        const p = PROFILES[prof];
        if (!p || !Array.isArray(list) || p.lob === 'ANY') continue;
        for (const e of list) if (e && e.claim && e.policy && e.lossDate) records.push({ claimNumber: e.claim, policyNumber: e.policy, lossDate: e.lossDate, lob: p.lob, state: p.state, fromPool: true });
      }
    } catch (_) { /* no pool either */ }
  }
  return records;
}

// ── Claim pool ──────────────────────────────────────────────────────────────────────────────────────────────────
// Claims created for the suite by scripts/provisionOneIncClaims.js (fresh FNOL per profile, verified usable). They
// come first, so runs use known-good claims instead of hunting through migrated data (per user direction 2026-10-20:
// create the claims the scenarios need upfront).
const POOL_FILE = path.join(STATE_DIR, `claim-pool-${TIER}.json`);
// {} only when there is no file: a read that lands mid-write (parallel builders / team Runners) is retried — returning {}
// there made the next save wipe the shared pool.
function readPool() {
  for (let i = 0; i < 20; i++) {
    let text;
    try { text = fs.readFileSync(POOL_FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; }
    try { if (text !== undefined) return JSON.parse(text); } catch (_) { /* partial write */ }
    const t = Date.now() + 250; while (Date.now() < t) { /* wait for the writer */ }
  }
  throw new Error(`claim pool ${POOL_FILE} is unreadable (still being written?) — not overwriting it`);
}
function addToPool(profile, entry) {
  // Parallel claim builders share this file: re-read after writing and re-apply if another writer's save dropped it.
  for (let i = 0; i < 5; i++) {
    const pool = readPool();
    const prev = (pool[profile] || []).find((e) => e.claim === entry.claim) || {};
    pool[profile] = (pool[profile] || []).filter((e) => e.claim !== entry.claim).concat({ ...prev, ...entry }); // keep policy/lossDate on re-check
    fs.mkdirSync(path.dirname(POOL_FILE), { recursive: true });
    fs.writeFileSync(POOL_FILE, JSON.stringify(pool, null, 2));
    const t = Date.now() + 300 + Math.floor(Math.random() * 700); while (Date.now() < t) { /* let a concurrent save land */ }
    const now = (readPool()[profile] || []).find((e) => e.claim === entry.claim);
    if (now && Object.keys(entry).every((k) => JSON.stringify(now[k]) === JSON.stringify(entry[k]))) return;
  }
}
// A policy FNOL can't use (claimant numbers exhausted, not in this environment, …) — remembered on the share so no
// later run tries it again.
// onlyProfile: the policy is fine in general but lacks what THIS profile needs (e.g. no Medical Expense coverage for
// C_SURC_LC50) — skip it for that profile only.
function markBadPolicy(profile, policy, reason, { onlyProfile = false } = {}) {
  const pool = readPool();
  pool._badPolicies = (pool._badPolicies || []).filter((b) => !(b.policy === policy && (!b.onlyProfile || b.profile === profile))).concat({ profile, policy, reason: String(reason).slice(0, 300), at: new Date().toISOString(), ...(onlyProfile ? { onlyProfile: true } : {}) });
  fs.mkdirSync(path.dirname(POOL_FILE), { recursive: true });
  fs.writeFileSync(POOL_FILE, JSON.stringify(pool, null, 2));
}
function poolClaims(profile) {
  return (readPool()[profile] || []).filter((e) => e.usable).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map((e) => e.claim);
}

// Policies to file NEW claims on (scripts/provisionOneIncClaims.js). Per user direction 2026-10-20: use policies from
// the TEST claim list (SMARTCOMM_DATA_DIR\Test Data\ClaimsCreatedLast3YrsInTest_*.xlsx) — they already carry a cloud
// claim, so they exist in this environment — and file the new claim the day after that claim's loss date, which keeps
// the loss inside the policy term (never later than today). One entry per policy, newest claim first, skipping
// policies the pool already used. Returns [{ policyNumber, lossDate: 'MM/DD/YYYY', state, basedOn }].
function policyCandidates(profile, { exclude = [] } = {}) {
  const p = PROFILES[profile];
  if (!p) throw new Error(`unknown claim profile "${profile}"`);
  const pool = readPool();
  // Never: policies tried in this call or marked bad. Policies the pool already filed a claim on come LAST, not never —
  // fresh-data runs (2026-10-27) need more new claims than there are untouched policies (21 for PA auto).
  const used = new Set([...exclude, ...(pool._badPolicies || []).filter((b) => !b.onlyProfile || b.profile === profile).map((b) => b.policy)].filter(Boolean));
  const poolUse = {};
  for (const e of pool[profile] || []) if (e.policy) poolUse[e.policy] = (poolUse[e.policy] || 0) + 1;
  const seen = new Set();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const fmt = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
  // Policies with the FEWEST existing claims first. CONFIRMED 2026-10-21: busy test policies fail FNOL at the final
  // save with "Please enter a claimant number for this exposure" (their claimant numbers are used up — claimant
  // numbers are unique per policy), while a lightly used policy saved fine.
  const claimsPerPolicy = {};
  for (const r of allRecords()) claimsPerPolicy[r.policyNumber] = (claimsPerPolicy[r.policyNumber] || 0) + 1;
  // Claimant numbers already taken on each policy (FNOL / exposure ledger) — fewer taken = fewer refused saves.
  let takenNos = {};
  try { takenNos = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'results', 'used-claimant-numbers.json'), 'utf8')); } catch (_) {}
  const taken = (pn) => (takenNos[pn] || []).length;
  // Only policies whose existing claim is recent (loss date within the last year) — an older one's term has likely
  // ended and Find Policy won't attach it (CONFIRMED 2026-10-21 with a 2021 loss date).
  const yearAgo = new Date(today); yearAgo.setFullYear(yearAgo.getFullYear() - 1);
  // Aged profiles (minAgeYears) want the opposite: an existing claim at least that old.
  const ageYears = (r) => (today - new Date(r.lossDate)) / 31557600000;
  // Extra policies found in PolicyCenter TEST (in force, no claims yet) — <TestData>/extra-policies-<tier>.json
  // { "WC:PA": [{ policyNumber, effective, expiration, name }] } (user direction 2026-11-03: the TEST claim list's WC PA
  // policies were all exhausted — claimant numbers used up). They come FIRST: no claims → no claimant-number clashes.
  // Loss date: 7 days ago, kept inside the term. Not for aged profiles (minAgeYears).
  let extra = [];
  if (!p.minAgeYears) { // pinned profiles (p.policies) take extras too, limited to their own policies (2026-11-18)
    try {
      const file = path.join(STATE_DIR, `extra-policies-${TIER}.json`);
      extra = (JSON.parse(fs.readFileSync(file, 'utf8'))[`${p.lob}:${p.state}`] || [])
        .filter((e) => e.policyNumber && !used.has(e.policyNumber) && (!p.policies || p.policies.includes(e.policyNumber)))
        .map((e) => {
          const eff = new Date(e.effective); const exp = new Date(e.expiration || '2999-01-01');
          const d = new Date(today); d.setDate(d.getDate() - 7);
          if (d < eff) d.setTime(eff.getTime() + 86400000);
          if (d >= exp || d > today) return null;
          return { policyNumber: e.policyNumber, lossDate: fmt(d), state: p.state, basedOn: `PolicyCenter TEST in-force policy (${e.name || 'extra list'})`, extra: true };
        }).filter(Boolean)
        .sort((a, b) => (poolUse[a.policyNumber] || 0) - (poolUse[b.policyNumber] || 0));
    } catch (_) { /* no extra list */ }
  }
  return [...extra, ...allRecords()
    .filter((r) => r.lob === p.lob && r.state === p.state && p.prefix.test(r.claimNumber || '') && r.policyNumber && r.lossDate
      && (!p.policies || p.policies.includes(r.policyNumber))
      && (p.minAgeYears ? ageYears(r) >= p.minAgeYears : p.allowOldTerm || new Date(r.lossDate) >= yearAgo))
    .sort((a, b) => ((poolUse[a.policyNumber] || 0) - (poolUse[b.policyNumber] || 0)) || (taken(a.policyNumber) - taken(b.policyNumber)) || (claimsPerPolicy[a.policyNumber] - claimsPerPolicy[b.policyNumber]) || String(b.claimNumber).localeCompare(String(a.claimNumber)))
    .filter((r) => { if (seen.has(r.policyNumber) || used.has(r.policyNumber)) return false; seen.add(r.policyNumber); return true; })
    .map((r) => {
      const d = new Date(r.lossDate);
      if (Number.isNaN(d.getTime())) return null;
      // A pinned policy (profile.policies) files several claims: spread their loss dates (+1..+20 days) so they are not
      // flagged as duplicates of each other.
      d.setDate(d.getDate() + 1 + (p.policies ? Math.floor(Math.random() * 20) : 0));
      return { policyNumber: r.policyNumber, lossDate: fmt(d > today ? today : d), state: r.state, basedOn: `${r.claimNumber} (DoL ${r.lossDate})` };
    })
    .filter(Boolean)];
}

// Ordered candidate claims for a profile (pinned > provisioned pool > remembered > seeds > newest test-data claims).
function candidates(profile, limit = 4, { ignorePinned = false } = {}) {
  const p = PROFILES[profile];
  if (!p) throw new Error(`unknown claim profile "${profile}"`);
  const pinned = process.env[`ONEINC_CLAIM_${profile}`];
  if (pinned && !ignorePinned) return [pinned];
  const out = [];
  const push = (c) => { if (c && !out.includes(c)) out.push(c); };
  // seedFirst: the seed is the live answer (read from a ledger) and beats a remembered claim (PAYEE_EXPEDITE, 2026-11-13).
  if (p.seedFirst) (p.seed || []).forEach(push);
  poolClaims(profile).forEach(push);
  push(readCache()[profile]);
  (p.seed || []).forEach(push);
  if (p.poolOnly) return out.slice(0, limit);
  allRecords().filter((r) => r.lob === p.lob && r.state === p.state && p.prefix.test(r.claimNumber || ''))
    .sort((a, b) => String(b.claimNumber).localeCompare(String(a.claimNumber)))
    .forEach((r) => push(r.claimNumber));
  return out.slice(0, limit);
}

module.exports = { PROFILES, candidates, remember, forget, CACHE_FILE, POOL_FILE, readPool, addToPool, poolClaims, policyCandidates, markBadPolicy };
