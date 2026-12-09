#!/usr/bin/env node
/**
 * scripts/runSmartSummary.js - CC Cloud FE, UC-4 Smart Summarization (Smart Claim Overview), cases FE-SS-001..018.
 *
 *   CC_TIER=dev node scripts/runSmartSummary.js [--only=FE-SS-004,FE-SS-007] [--topsheet=<claim>] [--nodata=<claim>] [--docs=<claim>]
 *     [--docclaims=<claim,claim>] (claims holding ImageRight test documents) [--largenotes=<claim>] [--notes=110]
 *   Cases + Jira story mapping: helpers/smartSummary/cases.js. SLA thresholds: SS_SLA_FE_SS_059..064 (seconds).
 *
 * Needs the Smart Claim Overview SSO session (scripts/smartSummarySso.js, headed, once per tier).
 * Writes results/summarization/run-<tier>-<stamp>/{results.json, *.png, SmartSummary_<tier>_<stamp>.xlsx}.
 *
 * Verdicts: PASS / FAIL / REVIEW (AI output captured, needs a person to judge) / BLOCKED (data or access missing).
 * Cases that need a file uploaded to the claim are BLOCKED while ClaimCenter has no upload path on this tier (documents come
 * from ImageRight; CC only offers "Indicate the existence of NON-ImageRight document" and "Create from a template").
 */
'use strict';
process.env.CC_ENV = 'cloud';
process.env.CC_TIER = process.env.CC_TIER || 'dev';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const ss = require('../helpers/smartSummary/smartSummary');

const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=');
const TIER = process.env.CC_TIER;
const pool = (() => { try { return JSON.parse(fs.readFileSync('results/summarization/devPool.json', 'utf8')); } catch { return []; } })();
const fromPool = (tag) => (pool.filter((x) => x.tag === tag).pop() || {}).cn;
const CLAIMS = {
  topsheet: arg('topsheet') || fromPool('topsheet') || 'CA-IN-04-26-0000745',
  nodata: arg('nodata') || fromPool('nodata') || 'CA-IN-04-26-0000746',
  existing: arg('docs') || 'CA-IN-04-26-0000201',
  largenotes: arg('largenotes') || fromPool('largenotes') || '',
  covnone: arg('covnone') || '',
  covmulti: arg('covmulti') || '',
  covdocs: arg('covdocs') || '',
};
const NOTE_TARGET = Number(arg('notes') || 110);
const LOSS_DESC = /rear-ended|red light|neck pain/i; // what the FNOL description of the topsheet claim says
const ONLY = arg('only') ? new Set(arg('only').split(',')) : null;
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.join('results', 'summarization', `run-${TIER}-${stamp}`);
fs.mkdirSync(OUT, { recursive: true });

const { CASES, STORY_TITLES } = require('../helpers/smartSummary/cases');
const CASE = Object.fromEntries(CASES.map((c) => [c.id, c]));
const timings = []; // { metric, ms, claim, id, note } - feeds the SLA cases (GCCM-1099) and the SLA sheet
const timing = (metric, ms, claim, id = '', note = '') => { if (ms) timings.push({ metric, ms, claim, id, note }); };
const results = [];
const rec = (id, title, claim, verdict, checks, notes = '', extra = {}) => {
  results.push({ id, story: (CASE[id] || {}).story || '', title, claim, verdict, checks, notes, ...extra });
  console.log(`${id} ${verdict}${notes ? ' - ' + notes.slice(0, 140) : ''}`);
};
const check = (name, ok, expected, actual) => ({ name, result: ok === null ? 'REVIEW' : ok ? 'PASS' : 'FAIL', expected, actual: String(actual ?? '').slice(0, 600) });
const verdictOf = (checks) => (checks.some((c) => c.result === 'FAIL') ? 'FAIL' : checks.some((c) => c.result === 'REVIEW') ? 'REVIEW' : 'PASS');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const mdy = (s) => { const d = new Date(s); return isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`; };
const want = (id) => !ONLY || ONLY.has(id);
const BLOCK_UPLOAD = 'No way to upload a file to a claim in CC Cloud ' + TIER.toUpperCase() + ' (New Document only offers "Indicate the existence of NON-ImageRight document/media" and "Create from a template"; real files come from ImageRight). Needs a claim with ImageRight documents, or DCS/ImageRight on this tier.';

async function shot(page, name) { await page.screenshot({ path: path.join(OUT, name + '.png') }).catch(() => {}); return name + '.png'; }

async function withClaim(browser, claim, fn) {
  const ctx = await ss.newContext(browser);
  const page = await ctx.newPage();
  try {
    await ss.openClaim(page, claim);
    const header = await ss.claimHeader(page);
    const t0 = Date.now();
    const fr = await ss.openSummarizer(page);
    timing('overviewLoad', Date.now() - t0, claim);
    return await fn({ page, fr, header });
  } finally { await ss.saveSession(ctx); await ctx.close(); }
}

async function run() {
  const browser = await chromium.launch({ headless: !process.argv.includes('--headed') });
  const docState = {}; // claim -> readDocuments()
  try {
    // ── FE-SS-004 / 005: Top Sheet generated, facts match the claim file ────────────────────────────────────────────
    if (want('FE-SS-004') || want('FE-SS-005') || want('FE-SS-006')) {
      await withClaim(browser, CLAIMS.topsheet, async ({ page, fr, header }) => {
        let o = await ss.readOverview(fr);
        const s0 = await shot(page, 'FE-SS-004-overview');
        if (!o.whatHappened && o.regenerateEnabled) { await ss.regenerate(fr); o = await ss.readOverview(fr); }
        if (want('FE-SS-004')) {
          const c = [
            check('Claim Summary section shown', /What happened/i.test(o.summaryText), 'Claim Summary with "What happened"', o.summaryText.slice(0, 200)),
            check('Summary status is settled (GENERATED)', /up to date/i.test(o.summaryStatus), 'Up to date', o.summaryStatus),
            check('Generated timestamp shown', !!o.generatedAt, 'Generated <date> at <time>', o.generatedAt),
            check('High Level Facts of Loss shown', o.vehicles !== null && o.injuries !== null && o.services !== null, 'Vehicles / Services / Injuries counts', `${o.vehicles}/${o.services}/${o.injuries}`),
            check('Claim Info shown', !!o.policyNumber && !!o.insured, 'Insured, policy, loss cause, date, location, reserves', `${o.insured} | ${o.policyNumber} | ${o.lossCause} | ${o.dateOfLoss} | ${o.lossLocation} | ${o.reserves}`),
            check('AI disclaimer shown', /Guidewire AI can make mistakes/i.test(o.raw), 'Disclaimer under the summary', ''),
            check('Summary text reviewed by a person', null, 'Readable, no made-up content', o.whatHappened),
          ];
          rec('FE-SS-004', 'Generate Top Sheet (Notes + What happened)', CLAIMS.topsheet, verdictOf(c), c, '', { screenshot: s0, summary: o.whatHappened });
        }
        if (want('FE-SS-005')) {
          const wh = norm(o.whatHappened);
          const ld = await ss.claimLossDetails(page);
          const sumTime = (o.whatHappened.match(/at (\d{1,2}:\d{2} ?[AP]M)/i) || [])[1] || '';
          const c = [
            check('Policy number = CC', o.policyNumber === header.policy, header.policy, o.policyNumber),
            check('Insured = CC', norm(o.insured) === norm(header.insured), header.insured, o.insured),
            check('Date of loss = CC', mdy(o.dateOfLoss) === mdy(header.dol), header.dol, o.dateOfLoss),
            check('What happened states the loss date', new RegExp(new Date(header.dol).toLocaleString('en-US', { month: 'long' }).toLowerCase() + ' ' + new Date(header.dol).getDate()).test(wh), header.dol, o.whatHappened.slice(0, 160)),
            check('What happened states the loss location (city)', !o.lossLocation || o.lossLocation.split(/\s+/).filter((w) => w.length > 3 && /^[A-Z]+$/.test(w)).some((w) => wh.includes(w.toLowerCase())), o.lossLocation, o.whatHappened.slice(0, 200)),
            check('Loss time = CC Loss Details', !sumTime || norm(sumTime) === norm(ld.lossTime), ld.lossTime, sumTime || '(no time in summary)'),
            check('What happened reflects the CC loss description', LOSS_DESC.test(o.whatHappened) || (ld.description && norm(o.whatHappened).includes(norm(ld.description).split(' ').slice(3, 7).join(' '))), `Loss Details > Description: "${ld.description}"`, o.whatHappened),
            check('Injuries count consistent with the claim (description reports neck pain)', null, 'Injury count vs description', `Injuries involved: ${o.injuries}`),
            check('No made-up facts (person to confirm)', null, 'Every statement traceable to the claim', o.whatHappened),
          ];
          rec('FE-SS-005', 'Fact accuracy vs the claim file', CLAIMS.topsheet, verdictOf(c), c, '', { header, overview: { ...o, raw: undefined } });
        }
        if (want('FE-SS-006')) {
          rec('FE-SS-006', 'Multi-vehicle / fleet claim', CLAIMS.topsheet, 'BLOCKED', [check('Vehicles involved shown', null, '2+ vehicles attributed correctly', `Vehicles involved: ${o.vehicles}`)],
            `No CA claim with 2+ vehicle incidents on ${TIER.toUpperCase()}: the DEV CA policy (1001002710) has no listed drivers, so FNOL cannot save a vehicle incident ("Driver Name" required, no options).`);
        }
      });
    }

    // ── FE-SS-007: regenerate only when input changes ──────────────────────────────────────────────────────────────
    if (want('FE-SS-007')) {
      const c = [];
      let notes = '';
      await withClaim(browser, CLAIMS.topsheet, async ({ page, fr }) => {
        const a = await ss.readOverview(fr);
        c.push(check('(a) No change: Regenerate not offered / cached summary reused', /up to date/i.test(a.summaryStatus) && !a.regenerateEnabled, 'Up to date, Regenerate disabled', `${a.summaryStatus}, Regenerate ${a.regenerateEnabled ? 'enabled' : 'disabled'}`));
        const ok = await ss.addNote(page, { subject: 'Recorded statement - other driver', body: 'SS-007 automation: recorded statement taken from the other driver (sedan). She confirms she was stopped at the red light and was struck from behind by the insured box truck; she went to urgent care the same day for neck stiffness.' });
        c.push(check('(b) note added in CC', ok, 'Note saved', ok));
        // The change is picked up asynchronously: re-open the overview every 20 s for up to 5 min.
        const t0 = Date.now();
        let fr2; let b1;
        while (true) {
          await page.getByText('Summary', { exact: true }).first().click().catch(() => {});
          await page.waitForTimeout(2000);
          fr2 = await ss.openSummarizer(page);
          b1 = await ss.readOverview(fr2);
          if (!/up to date/i.test(b1.summaryStatus) || b1.regenerateEnabled || Date.now() - t0 > 300000) break;
          await page.waitForTimeout(20000);
        }
        await shot(page, 'FE-SS-007-after-note');
        c.push(check('(b) after the note: summary flagged as changed / Regenerate offered', !/up to date/i.test(b1.summaryStatus) || b1.regenerateEnabled, 'Out of date and/or Regenerate enabled (within 5 min)', `${b1.summaryStatus}, Regenerate ${b1.regenerateEnabled ? 'enabled' : 'disabled'} after ${Math.round((Date.now() - t0) / 1000)}s`));
        const r = await ss.regenerate(fr2); timing("regenerate", r.ms, CLAIMS.topsheet, "FE-SS-007");
        await shot(page, 'FE-SS-007-regenerated');
        c.push(check('(b) Regenerate produced a new summary', r.clicked && r.after.generatedAt !== a.generatedAt, `new Generated stamp (was ${a.generatedAt})`, `${r.after.generatedAt} (statuses seen: ${r.statuses.join(' > ')}, ${Math.round((r.ms || 0) / 1000)}s)`));
        c.push(check('(b) New summary uses the new note', /statement|urgent care|stiff|struck from behind/i.test(r.after.summaryText), 'mentions the recorded statement / urgent care', r.after.whatHappened));
        notes = r.clicked ? '' : 'Regenerate button was not enabled after adding a note.';
      });
      rec('FE-SS-007', 'Regenerate only when input changes (hash)', CLAIMS.topsheet, verdictOf(c), c, notes);
    }

    // ── FE-SS-016: inconsistency detection ─────────────────────────────────────────────────────────────────────────
    if (want('FE-SS-016')) {
      const c = [];
      await withClaim(browser, CLAIMS.topsheet, async ({ page }) => {
        const ok = await ss.addNote(page, { subject: 'Insured driver statement', body: 'SS-016 automation: insured driver states the box truck was PARKED and unoccupied in the lot on W Bethel Ave when the sedan backed into it. No one was in the truck.' });
        c.push(check('conflicting note added', ok, 'Note saved', ok));
        const t0 = Date.now();
        let fr; let o0;
        while (true) {
          await page.getByText('Summary', { exact: true }).first().click().catch(() => {});
          await page.waitForTimeout(2000);
          fr = await ss.openSummarizer(page);
          o0 = await ss.readOverview(fr);
          if (o0.regenerateEnabled || Date.now() - t0 > 300000) break;
          await page.waitForTimeout(20000);
        }
        const r = await ss.regenerate(fr); timing("regenerate", r.ms, CLAIMS.topsheet, "FE-SS-016");
        await shot(page, 'FE-SS-016-regenerated');
        const o = r.after;
        c.push(check('Conflict flagged (Claim Intel Signals or summary)', /inconsisten|conflict|discrepan|contradict|differ|disput/i.test(o.intelSignals + ' ' + o.summaryText.replace(/SS-0dd automation:/g, '')), 'Inconsistency between the statement and the loss description is flagged', `Signals: ${o.intelSignals} || Summary: ${o.whatHappened}`));
        c.push(check('Summary does not merge the two versions into one story (person to confirm)', null, 'Both versions attributed to their source', o.whatHappened));
      });
      rec('FE-SS-016', 'Inconsistency detection', CLAIMS.topsheet, verdictOf(c), c);
    }

    // ── FE-SS-018: claim with no docs or notes ─────────────────────────────────────────────────────────────────────
    if (want('FE-SS-018')) {
      await withClaim(browser, CLAIMS.nodata, async ({ page, fr, header }) => {
        let o = await ss.readOverview(fr);
        if (!o.whatHappened && o.regenerateEnabled) { await ss.regenerate(fr); o = await ss.readOverview(fr); }
        await shot(page, 'FE-SS-018-overview');
        const d = await ss.readDocuments(fr);
        const c = [
          check('No documents listed', d.none, 'No documents found', d.none ? 'No documents found' : d.rows.join(' / ')),
          check('Summary limited to FNOL facts or a "not enough data" message', /not enough|insufficient|no (notes|data)/i.test(o.summaryText) || (o.whatHappened.length < 900), '"Not enough data" or a short FNOL-only summary', o.whatHappened || o.summaryText),
          check('Nothing made up (person to confirm)', null, 'No injuries, parties or amounts that are not on the claim', o.whatHappened),
          check('Facts header = CC', o.policyNumber === header.policy && mdy(o.dateOfLoss) === mdy(header.dol), `${header.policy} ${header.dol}`, `${o.policyNumber} ${o.dateOfLoss}`),
        ];
        rec('FE-SS-018', 'Claim with no docs or notes', CLAIMS.nodata, verdictOf(c), c, '', { summary: o.whatHappened });
      });
    }

    // ── Document cases (GCCM-1092/1094/1095/1096/1097/1100): catalog-driven, need ImageRight documents on a claim ──────
    // A document is matched by its case tag in the name ("SS-031 ...") first, then by the case's `match` regex.
    const docCases = CASES.filter((c) => c.kind === 'doc' && want(c.id));
    if (docCases.length) {
      const docClaims = [...new Set([...(arg('docclaims') ? arg('docclaims').split(',') : []), CLAIMS.existing, CLAIMS.topsheet].filter(Boolean))];
      for (const claim of docClaims) {
        await withClaim(browser, claim, async ({ fr }) => { docState[claim] = await ss.readDocuments(fr); }).catch((e) => { docState[claim] = { none: true, rows: [], err: e.message }; });
      }
      const tagRe = (id) => new RegExp('\\b' + id.replace(/^FE-/, '') + '\\b', 'i');
      const findDoc = (cs) => {
        for (const re of [tagRe(cs.id), cs.match]) {
          const hit = Object.entries(docState).find(([, d]) => !d.none && d.rows.some((r) => re.test(r)));
          if (hit) return { claim: hit[0], re };
        }
        return null;
      };
      const anyDocs = Object.values(docState).some((d) => !d.none);
      for (const cs of docCases) {
        const f = findDoc(cs);
        if (!f) {
          rec(cs.id, cs.title, docClaims.join(', '), 'BLOCKED', [check('Matching document on the claim', false, `${cs.data} (name it "${cs.id.replace(/^FE-/, '')} ..." or matching ${cs.match})`, anyDocs ? 'no matching document' : 'No documents found')], (anyDocs ? 'No document of this kind on the claims. ' : '') + BLOCK_UPLOAD);
          continue;
        }
        await withClaim(browser, f.claim, async ({ page, fr }) => {
          const r = await ss.summarizeDocuments(fr, f.re, { limit: cs.multi || Infinity, timeout: cs.expectSkip ? 120000 : 300000 });
          timing(cs.multi ? 'docSummarizeMulti' : 'docSummarize', r.ms, f.claim, cs.id, [cs.sizeMb && `${cs.sizeMb} MB`, cs.pages && `${cs.pages} pages`, r.picked && `${r.picked} doc(s)`].filter(Boolean).join(', '));
          const ds = await ss.readDocumentSummary(fr);
          await shot(page, cs.id + '-docsummary');
          const body = ds.raw || '';
          let c;
          if (cs.expectSkip) {
            c = [
              check('Document selected', r.picked > 0, 'matching document present', r.picked),
              check('Not summarized (skipped / clear message)', r.after === r.before || /not supported|unsupported|skipp|excluded|cannot/i.test(body + r.after), 'skipped or an "unsupported" message, no summary text', String(r.after).slice(0, 300)),
            ];
          } else {
            c = [
              check('Document(s) selected and summarized', r.picked > 0 && r.after !== r.before, 'Generated summaries list updated', r.after),
              check('Document Summary tab enabled', ds.enabled, 'enabled', ds.enabled),
              check('Summary is not empty', body.replace(/\s+/g, ' ').length > 200, '> 200 characters of summary', body.length),
            ];
            if (cs.expect && cs.expect.length) {
              const found = cs.expect.filter((k) => body.toLowerCase().includes(k));
              c.push(check('Key content present', found.length > 0, cs.expect.join(' / '), found.join(', ') || 'none'));
            }
            if (cs.multi) c.push(check(`${cs.multi} documents summarized together`, r.picked >= cs.multi, `${cs.multi} selected`, r.picked));
            if (cs.needLinks) c.push(check('Summary links to its source documents', (ds.links || []).length > 0, 'links to the source document/version', JSON.stringify(ds.links || []).slice(0, 400)));
            c.push(check('Content reviewed by a person', null, cs.title, body.slice(0, 1500)));
          }
          rec(cs.id, cs.title, f.claim, verdictOf(c), c, '', { ms: r.ms });
        });
      }
    }

    // ── GCCM-1105 Larger claim notes: claim seeded with ~110 notes (planted facts early / middle / late) ─────────────
    const bulkIds = CASES.filter((c) => c.kind === 'bulk').map((c) => c.id).filter(want);
    if (bulkIds.length) {
      if (!CLAIMS.largenotes) {
        bulkIds.forEach((id) => rec(id, CASE[id].title, '', 'BLOCKED', [], `No large-notes claim: file one with "node results/summarization/fileDevClaim.js largenotes" (tag largenotes) or pass --largenotes=<claim>.`));
      } else {
        const PLANT = { 3: 'Rental car with Enterprise authorized for 14 days at $45/day.', 55: 'Subrogation demand of $12,850 sent to Hartford for the trailer damage.', 108: 'Settlement offer of $8,400 accepted by the claimant on the BI exposure.' };
        const KEYS = { early: /enterprise|rental/i, middle: /12,?850|subrogation|hartford/i, late: /8,?400|settlement/i };
        const poolFile = 'results/summarization/devPool.json';
        const entry = pool.find((x) => x.cn === CLAIMS.largenotes) || null;
        const have = (entry && entry.notesSeeded) || Number(arg('notesseeded') || 0);
        if (have < NOTE_TARGET) {
          const topics = ['Called insured, left voicemail.', 'Reviewed photos from the insured.', 'Diary: follow up with appraiser.', 'Spoke with the other driver; no change in account.', 'Received repair status update from the shop.', 'Supervisor review: reserves adequate.', 'Medical bills received, forwarded to bill review.', 'Recorded statement scheduled.'];
          const ctx = await ss.newContext(browser); const page = await ctx.newPage();
          try {
            await ss.openClaim(page, CLAIMS.largenotes);
            let n = have;
            for (let i = have + 1; i <= NOTE_TARGET; i++) {
              const body = `Note ${i}: ${PLANT[i] || topics[i % topics.length]}`;
              if (await ss.addNote(page, { subject: `SS-1105 note ${i}`, body })) n = i;
              if (entry && i % 10 === 0) { entry.notesSeeded = n; fs.writeFileSync(poolFile, JSON.stringify(pool, null, 1)); }
            }
            if (entry) { entry.notesSeeded = n; fs.writeFileSync(poolFile, JSON.stringify(pool, null, 1)); }
            console.log(`seeded notes on ${CLAIMS.largenotes}: ${n}`);
          } finally { await ss.saveSession(ctx); await ctx.close(); }
        }
        await withClaim(browser, CLAIMS.largenotes, async ({ page, fr }) => {
          let o = await ss.readOverview(fr);
          let rg = null;
          if (o.regenerateEnabled) { rg = await ss.regenerate(fr); o = await ss.readOverview(fr); timing('regenerateLarge', rg.ms, CLAIMS.largenotes, 'FE-SS-058', `${NOTE_TARGET} notes`); }
          await shot(page, 'FE-SS-056-large-notes');
          const s = o.whatHappened || o.summaryText || '';
          if (want('FE-SS-056')) { const c = [check('Summary generated', s.length > 200, 'non-empty summary', s.length), check('Status settled', /up to date/i.test(o.summaryStatus), 'Up to date', o.summaryStatus), check('Content reviewed by a person', null, 'Coherent summary of a long file', s.slice(0, 1500))]; rec('FE-SS-056', CASE['FE-SS-056'].title, CLAIMS.largenotes, verdictOf(c), c); }
          if (want('FE-SS-057')) { const c = Object.entries(KEYS).map(([k, re]) => check(`Fact from ${k} notes kept`, re.test(s), String(re), (s.match(re) || ['missing'])[0])); rec('FE-SS-057', CASE['FE-SS-057'].title, CLAIMS.largenotes, verdictOf(c), c, '', { summary: s }); }
          if (want('FE-SS-058')) {
            const ok = await ss.addNote(page, { subject: 'SS-1105 regen', body: `Note ${NOTE_TARGET + 1}: claimant returned the rental car.` });
            const fr2 = await ss.openSummarizer(page);
            let r = null; const t0 = Date.now();
            while (Date.now() - t0 < 300000) { const x = await ss.readOverview(fr2); if (x.regenerateEnabled) { r = await ss.regenerate(fr2); break; } await page.waitForTimeout(20000); }
            if (r) timing('regenerateLarge', r.ms, CLAIMS.largenotes, 'FE-SS-058', `${NOTE_TARGET + 1} notes`);
            const c = [check('Note added', ok, 'saved', ok), check('Regenerate completed', !!(r && r.clicked), 'regenerated', r ? `${Math.round(r.ms / 1000)}s` : 'Regenerate never enabled in 5 min')];
            rec('FE-SS-058', CASE['FE-SS-058'].title, CLAIMS.largenotes, verdictOf(c), c, '', { ms: r && r.ms });
          }
        });
      }
    }

    // ── Cases this harness cannot run unattended ───────────────────────────────────────────────────────────────────
    if (want('FE-SS-014')) rec('FE-SS-014', 'Permission-controlled access', '', 'BLOCKED', [], 'Needs an SSO sign-in to the Smart Claim Overview as each role (adjuster, supervisor, no-access user, su); only one SSO identity is saved.');
    if (want('FE-SS-017')) rec('FE-SS-017', CASE['FE-SS-017'].title, '', 'BLOCKED', [], `No CA claim with 100+ documents/notes on ${TIER.toUpperCase()}; the DEV claims have none (documents need ImageRight).`);

    // ── Coverage Analysis tab (UC-2) captured for reference on the existing claim ─────────────────────────────────
    if (want('COV')) {
      await withClaim(browser, CLAIMS.existing, async ({ page, fr }) => {
        const cv = await ss.readCoverage(fr); timing("coverage", cv.ms, CLAIMS.existing, "COV");
        await shot(page, 'COV-coverage-analysis');
        rec('COV', 'Coverage Analysis tab renders (reference, UC-2)', CLAIMS.existing, cv.done ? 'REVIEW' : 'FAIL', [check('Analysis finished', cv.done, 'report rendered', `${Math.round(cv.ms / 1000)}s`), check('Report content', null, 'coverage verdict per exposure', cv.raw.slice(0, 1500))]);
      });
    }

    // ── GCCM-1108 Coverage Analysis cases (FE-SS-066..076) ───────────────────────────────────────────────────────────
    const covIds = CASES.filter((c) => c.story === CASE['FE-SS-066'].story && /^FE-SS-0(6[6-9]|7\d)$/.test(c.id)).map((c) => c.id);
    if (covIds.some(want)) {
      const ccExposures = (page) => page.locator('[id*="ExposuresLV"] tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.innerText.trim())).filter((c) => c.length > 6 && /^\d+$/.test(c[1] || c[2] || '')));
      const coverageOf = (cells) => cells.find((c, i) => i > 3 && /Liability|Collision|Comprehensive|Medical|PIP|Uninsured|Underinsured|Single Limit|Silver|Rental|Towing|Damage|Bodily|Property/i.test(c)) || '';
      const tags = (t) => (t.match(/^(COVERED|NOT COVERED|UNCLEAR|EXCLUDED|LIKELY COVERED|PARTIALLY COVERED|DENIED|POTENTIALLY COVERED)$/gm) || []).map((x) => x.trim());
      const report = (raw) => raw.replace(/^[\s\S]*?Coverage Analysis Report/, '').replace(/Guidewire AI can make mistakes[\s\S]*$/, '').trim();
      const runCov = async (claim, fn) => withClaim(browser, claim, async (ctx) => {
        await ctx.page.getByText('Overview', { exact: true }).first().click().catch(() => {}); await ctx.page.waitForTimeout(3000);
        const exps = await ccExposures(ctx.page).catch(() => []);
        const fr = await ss.openSummarizer(ctx.page);
        const cv = await ss.readCoverage(fr); timing('coverage', cv.ms, claim, 'FE-SS-066..074');
        return fn({ ...ctx, fr, exps, cv, body: report(cv.raw) });
      }).catch((e) => { for (const id of covIds.filter(want)) if (!results.some((r) => r.id === id)) rec(id, CASE[id].title, claim, 'ERROR', [], e.message.split('\n')[0]); });

      if (want('FE-SS-066') && CLAIMS.covnone) await runCov(CLAIMS.covnone, async ({ page, exps, cv, body }) => {
        await shot(page, 'FE-SS-066-no-exposures');
        const c = [check('Claim has no exposures in CC', exps.length === 0, 0, exps.length), check('Analysis finished', cv.done, 'done', `${Math.round(cv.ms / 1000)}s`), check('"Nothing to analyze" message', /No exposures have been recorded|nothing to analyze/i.test(body), 'No exposures ... nothing to analyze', body.slice(0, 300))];
        rec('FE-SS-066', CASE['FE-SS-066'].title, CLAIMS.covnone, verdictOf(c), c);
      });

      const main = CLAIMS.covmulti || CLAIMS.existing;
      if (['FE-SS-067', 'FE-SS-068', 'FE-SS-069', 'FE-SS-071', 'FE-SS-072', 'FE-SS-073', 'FE-SS-074'].some(want)) await runCov(main, async ({ page, fr, exps, cv, body }) => {
        await shot(page, 'FE-SS-067-coverage-report');
        const covs = [...new Set(exps.map(coverageOf).filter(Boolean))];
        const claimants = [...new Set(exps.map((e) => e[e.length - 3] || '').filter(Boolean))];
        if (want('FE-SS-067')) {
          const said = Number((body.match(/(\d+) exposure\(s\) analyzed/) || [])[1] || 0); const heads = new Set((body.match(/Exposure (\d+) —/g) || [])).size; const mentions = Math.min(said, heads);
          const c = [check('Claim has 2+ exposures', exps.length >= 2, '>= 2', exps.length), check('Analysis finished', cv.done, 'done', `${Math.round(cv.ms / 1000)}s`), check('Report analyzed every CC exposure', exps.length > 0 && said === exps.length && heads === exps.length, `${exps.length} analyzed, ${exps.length} headings`, `${said} analyzed, ${heads} headings`), check('Report text', null, 'one verdict per exposure', body.slice(0, 1500))];
          rec('FE-SS-067', CASE['FE-SS-067'].title, main, verdictOf(c), c);
        }
        if (want('FE-SS-068')) {
          const missing = covs.filter((cv2) => !body.toLowerCase().includes(cv2.toLowerCase().slice(0, 12)));
          const c = [check('CC coverages found', covs.length > 0, '>= 1', covs.join(', ')), check('Every CC coverage named in the report', covs.length > 0 && !missing.length, 'all named', missing.length ? `missing: ${missing.join(', ')}` : 'all named')];
          rec('FE-SS-068', CASE['FE-SS-068'].title, main, verdictOf(c), c, `claimants: ${claimants.join(', ')}`);
        }
        if (want('FE-SS-069')) rec('FE-SS-069', CASE['FE-SS-069'].title, main, 'REVIEW', [check('Verdicts (compare with policy)', null, 'covered/excluded matches the policy', body.slice(0, 2000))]);
        if (want('FE-SS-073')) {
          const c = [check('Disclaimer shown', /Guidewire AI can make mistakes/i.test(cv.raw), 'Guidewire AI can make mistakes...', (cv.raw.match(/Guidewire AI can make mistakes[^\n]*/) || ['not found'])[0])];
          rec('FE-SS-073', CASE['FE-SS-073'].title, main, verdictOf(c), c);
        }
        if (want('FE-SS-072')) {
          const len0 = (await ss.text(fr)).length;
          const col = fr.getByRole('button', { name: /Collapse all/i }).first();
          const has = await col.count();
          if (has) { await col.click(); await page.waitForTimeout(1500); }
          const len1 = (await ss.text(fr)).length;
          const exp = fr.getByRole('button', { name: /Expand all/i }).first();
          const hasExp = await exp.count();
          if (hasExp) { await exp.click(); await page.waitForTimeout(1500); }
          const len2 = (await ss.text(fr)).length;
          await shot(page, 'FE-SS-072-expanded');
          const c = [check('"Collapse all" button present', !!has, 'present', has ? 'present' : 'missing'), check('Collapse hides report detail', has && len1 < len0, `< ${len0} chars`, `${len1} chars`), check('Expand restores detail', hasExp && len2 >= len0 * 0.9, `~${len0} chars`, hasExp ? `${len2} chars` : '"Expand all" button missing')];
          rec('FE-SS-072', CASE['FE-SS-072'].title, main, verdictOf(c), c);
        }
        if (want('FE-SS-074')) {
          await ss.tab(fr, 'Overview'); await page.waitForTimeout(2000);
          const cv2 = await ss.readCoverage(fr); const body2 = report(cv2.raw);
          const verdictWords = (t) => (t.match(/\b(covered|not covered|excluded|denied|likely covered|potentially|insufficient|unclear|applies|does not apply)\b/gi) || []).map((x) => x.toLowerCase()).join(',');
          const c = [check('Second analysis finished', cv2.done, 'done', `${Math.round(cv2.ms / 1000)}s`), check('Same verdict labels both times', [...new Set(tags(cv.raw))].sort().join(',') === [...new Set(tags(cv2.raw))].sort().join(','), [...new Set(tags(cv.raw))].join(', ') + ' (' + tags(cv.raw).length + ' provisions)', [...new Set(tags(cv2.raw))].join(', ') + ' (' + tags(cv2.raw).length + ' provisions)'), check('Same number of provisions assessed', tags(cv.raw).length === tags(cv2.raw).length ? true : null, tags(cv.raw).length, tags(cv2.raw).length), check('Second report', null, 'consistent with the first', body2.slice(0, 1200))];
          rec('FE-SS-074', CASE['FE-SS-074'].title, main, verdictOf(c), c);
        }
        if (want('FE-SS-071')) {
          const btn = fr.getByRole('button', { name: /Save as note/i }).first();
          const has = await btn.count();
          if (has) { await btn.click(); await page.waitForTimeout(2000); await fr.locator('textarea').last().fill('FE-SS-071 automation: coverage analysis saved as note').catch(() => {}); await fr.getByRole('button', { name: /^Save$/ }).last().click().catch(() => {}); await page.waitForTimeout(6000); }
          const msg = (await ss.text(fr)).match(/[^\n]*(saved|note)[^\n]*/gi) || [];
          await shot(page, 'FE-SS-071-save-as-note');
          await page.getByText('Notes', { exact: true }).first().click().catch(() => {}); await page.waitForTimeout(4000);
          const notes = await page.locator('body').innerText();
          const found = /coverage analysis/i.test(notes);
          await shot(page, 'FE-SS-071-claim-notes');
          const c = [check('"Save as note" button present', !!has, 'present', has ? 'present' : 'missing'), check('Coverage note on the claim', found, 'note mentioning Coverage Analysis', found ? 'found on Notes' : 'not found'), check('Confirmation', null, 'saved message', msg.slice(-3).join(' / '))];
          rec('FE-SS-071', CASE['FE-SS-071'].title, main, verdictOf(c), c);
        }
      });

      if (want('FE-SS-070')) {
        if (!CLAIMS.covdocs) rec('FE-SS-070', CASE['FE-SS-070'].title, '', 'BLOCKED', [], 'No CA claim with police report / estimate / medical report documents visible to the Summarizer yet (pass --covdocs=<claim>).');
        else await runCov(CLAIMS.covdocs, async ({ page, fr, cv, body: b0 }) => { let body = b0;
          const d = await ss.readDocuments(fr);
          await shot(page, 'FE-SS-070-coverage-docs');
          await ss.readCoverage(fr); await fr.getByRole('button', { name: /Expand all/i }).first().click().catch(() => {}); await page.waitForTimeout(1500); await fr.getByText(/^Sources \(\d+\)/).first().click().catch(() => {}); await page.waitForTimeout(1500); const full = await ss.text(fr); const cites = /police report|repair estimate|estimate of record|apprais|medical (report|record)/i.test(full.replace(/Data gaps[\s\S]*?Policy References/g, '')); body = full.replace(/^[\s\S]*?Coverage Analysis Report/, '').slice(0, 6000);
          const c = [check('Documents listed in Smart Claim Overview', !d.none && /\d+ documents?/i.test(d.raw), 'type groups with documents', (d.raw.match(/[A-Z][A-Za-z ]+?\s+\d+ documents?/g) || ['none']).join(', ')), check('Report refers to documents', cites, 'mentions police report / estimate / medical report', cites ? 'yes' : 'no'), check('Report text', null, 'uses document facts', body.slice(0, 1500))];
          rec('FE-SS-070', CASE['FE-SS-070'].title, CLAIMS.covdocs, verdictOf(c), c);
        });
      }
      if (want('FE-SS-075')) rec('FE-SS-075', CASE['FE-SS-075'].title, '', 'BLOCKED', [], 'Out of scope for this pass (commercial auto only).');
      if (want('FE-SS-076')) rec('FE-SS-076', CASE['FE-SS-076'].title, '', 'BLOCKED', [], 'Needs a second SSO identity without Smart Claim Overview access (same blocker as FE-SS-014).');
    }

    // ── GCCM-1099 SLA timings (from this run) + GCCM-1101 business sign-off ──────────────────────────────────────────
    for (const cs of CASES.filter((c) => c.kind === 'sla' && want(c.id))) {
      const t = timings.filter((x) => x.metric === cs.metric);
      if (!t.length) { rec(cs.id, cs.title, '', 'BLOCKED', [], `No ${cs.metric} timing in this run (the cases that produce it did not run or were blocked).`); continue; }
      const secs = t.map((x) => x.ms / 1000).sort((a, b) => a - b);
      const p = (q) => secs[Math.min(secs.length - 1, Math.floor(q * secs.length))];
      const limit = Number(process.env['SS_SLA_' + cs.id.replace(/-/g, '_')] || 0);
      const stats = `n=${secs.length} min=${secs[0].toFixed(1)}s median=${p(0.5).toFixed(1)}s p90=${p(0.9).toFixed(1)}s max=${secs[secs.length - 1].toFixed(1)}s`;
      const c = [check(limit ? `Within agreed SLA (${limit}s)` : 'SLA threshold (to be agreed in GCCM-1101)', limit ? secs[secs.length - 1] <= limit : null, limit ? `<= ${limit}s` : 'proposal: p90 + margin', stats)];
      rec(cs.id, cs.title, [...new Set(t.map((x) => x.claim))].join(', '), verdictOf(c), c, stats);
    }
    if (want('FE-SS-065')) rec('FE-SS-065', CASE['FE-SS-065'].title, '', 'REVIEW', [check('Business sign-off', null, 'thresholds agreed', 'Use the SLA sheet of this workbook; set SS_SLA_FE_SS_059..064 once agreed so later runs pass/fail against them')], 'Manual: business sign-off on the SLA sheet.');
  } catch (e) {
    rec('RUN', 'Harness', '', /SSO_EXPIRED/.test(e.message) ? 'BLOCKED' : 'ERROR', [], e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ tier: TIER, at: new Date().toISOString(), claims: CLAIMS, results, timings }, null, 1));
  await writeXlsx();
  const n = (v) => results.filter((r) => r.verdict === v).length;
  console.log(JSON.stringify({ out: OUT, PASS: n('PASS'), FAIL: n('FAIL'), REVIEW: n('REVIEW'), BLOCKED: n('BLOCKED'), ERROR: n('ERROR') }));
}

async function writeXlsx() {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const fill = { PASS: 'FFC6EFCE', FAIL: 'FFFFC7CE', REVIEW: 'FFFFEB9C', BLOCKED: 'FFD9D9D9', ERROR: 'FFFFC7CE' };
  const paint = (cell, v) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill[v] || 'FFFFFFFF' } }; };
  // Stories: one row per Jira story with its case counts
  const st = wb.addWorksheet('Stories');
  st.columns = [{ header: 'Story', width: 12 }, { header: 'Title', width: 60 }, { header: 'Cases', width: 8 }, { header: 'PASS', width: 7 }, { header: 'FAIL', width: 7 }, { header: 'REVIEW', width: 8 }, { header: 'BLOCKED', width: 9 }, { header: 'Case IDs', width: 60 }];
  for (const [key, title] of Object.entries(STORY_TITLES)) {
    const rs = results.filter((r) => r.story === key);
    const n = (v) => rs.filter((r) => r.verdict === v).length;
    st.addRow([key, title, rs.length, n('PASS'), n('FAIL'), n('REVIEW'), n('BLOCKED'), rs.map((r) => r.id).join(', ')]);
  }
  const ws = wb.addWorksheet('Results');
  ws.columns = [{ header: 'Case', width: 12 }, { header: 'Story', width: 12 }, { header: 'Title', width: 44 }, { header: 'Claim', width: 22 }, { header: 'Verdict', width: 10 }, { header: 'Time (s)', width: 9 }, { header: 'Notes', width: 80 }];
  for (const r of results) {
    const row = ws.addRow([r.id, r.story, r.title, r.claim, r.verdict, r.ms ? Math.round(r.ms / 1000) : '', r.notes || r.checks.filter((c) => c.result !== 'PASS').map((c) => `${c.name}: ${c.result}`).join('; ')]);
    paint(row.getCell(5), r.verdict);
  }
  const wc = wb.addWorksheet('Checks');
  wc.columns = [{ header: 'Case', width: 12 }, { header: 'Check', width: 50 }, { header: 'Result', width: 10 }, { header: 'Expected', width: 45 }, { header: 'Actual', width: 100 }];
  for (const r of results) for (const c of r.checks) paint(wc.addRow([r.id, c.name, c.result, c.expected, c.actual]).getCell(3), c.result);
  const sl = wb.addWorksheet('SLA timings');
  sl.columns = [{ header: 'Metric', width: 20 }, { header: 'Case', width: 12 }, { header: 'Claim', width: 22 }, { header: 'Seconds', width: 9 }, { header: 'Detail', width: 40 }];
  for (const t of timings) sl.addRow([t.metric, t.id, t.claim, Math.round(t.ms / 100) / 10, t.note]);
  for (const w of [st, ws, wc, sl]) { w.getRow(1).font = { bold: true }; w.views = [{ state: 'frozen', ySplit: 1 }]; w.eachRow((row) => { row.alignment = { vertical: 'top', wrapText: true }; }); }
  await wb.xlsx.writeFile(path.join(OUT, `SmartSummary_${TIER}_${stamp}.xlsx`));
}

run().catch((e) => { console.error(e); process.exit(1); });
