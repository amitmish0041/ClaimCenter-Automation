#!/usr/bin/env node
/**
 * scripts/runSmartSummary.js - CC Cloud FE, UC-4 Smart Summarization (Smart Claim Overview), cases FE-SS-001..018.
 *
 *   CC_TIER=dev node scripts/runSmartSummary.js [--only=FE-SS-004,FE-SS-007] [--topsheet=<claim>] [--nodata=<claim>] [--docs=<claim>]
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
};
const LOSS_DESC = /rear-ended|red light|neck pain/i; // what the FNOL description of the topsheet claim says
const ONLY = arg('only') ? new Set(arg('only').split(',')) : null;
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.join('results', 'summarization', `run-${TIER}-${stamp}`);
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const rec = (id, title, claim, verdict, checks, notes = '', extra = {}) => {
  results.push({ id, title, claim, verdict, checks, notes, ...extra });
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
    const fr = await ss.openSummarizer(page);
    return await fn({ page, fr, header });
  } finally { await ss.saveSession(ctx); await ctx.close(); }
}

async function run() {
  const browser = await chromium.launch({ headless: true });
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
        const r = await ss.regenerate(fr2);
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
        const r = await ss.regenerate(fr);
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

    // ── Document cases: need documents on the claim (Summarizer > Documents) ───────────────────────────────────────
    const docCases = [
      ['FE-SS-001', 'Classify + extract: Police Report (text PDF)', /police|crash|accident report/i],
      ['FE-SS-002', 'Extract content from scanned PDF / photo (OCR)', /scan|photo|jpg|jpeg|png|image/i],
      ['FE-SS-003', 'Unsupported files are skipped (video, zip)', /mp4|mov|avi|zip|video/i],
      ['FE-SS-008', 'Police Report summary', /police|crash/i],
      ['FE-SS-009', 'Vehicle Damage / appraisal summary', /apprais|estimate|damage/i],
      ['FE-SS-010', 'Medical Report summary', /medical|treatment|hospital|physician/i],
      ['FE-SS-011', 'Attorney / litigation docs not summarized', /attorney|letter of rep|summons|complaint|suit/i],
      ['FE-SS-012', 'Document revision creates a new version', /./],
      ['FE-SS-013', 'Document deletion', /./],
      ['FE-SS-015', 'Statements link to the source doc/version', /./],
    ].filter(([id]) => want(id));
    if (docCases.length) {
      for (const claim of [CLAIMS.existing, CLAIMS.topsheet]) {
        await withClaim(browser, claim, async ({ fr }) => { docState[claim] = await ss.readDocuments(fr); });
      }
      const withDocs = Object.entries(docState).find(([, d]) => !d.none);
      for (const [id, title, re] of docCases) {
        if (!withDocs) { rec(id, title, Object.keys(docState).join(', '), 'BLOCKED', [check('Documents on the claim (Summarizer > Documents)', false, 'At least one matching document', 'No documents found for this claim')], BLOCK_UPLOAD); continue; }
        const [claim, d] = withDocs;
        if (!d.rows.some((r) => re.test(r))) { rec(id, title, claim, 'BLOCKED', [check('Matching document on the claim', false, String(re), d.rows.join(' / '))], 'No document of this kind on the claim. ' + BLOCK_UPLOAD); continue; }
        await withClaim(browser, claim, async ({ page, fr }) => {
          const r = await ss.summarizeDocuments(fr, re);
          const ds = await ss.readDocumentSummary(fr);
          await shot(page, id + '-docsummary');
          const c = [
            check('Document(s) selected and summarized', r.picked > 0 && r.after !== r.before, 'Generated summaries list updated', r.after),
            check('Document Summary tab enabled', ds.enabled, 'enabled', ds.enabled),
            check('Content reviewed by a person', null, title, ds.raw.slice(0, 1500)),
          ];
          if (id === 'FE-SS-015') c.push(check('Summary links to its source documents', (ds.links || []).length > 0, 'links to the source document/version', JSON.stringify(ds.links || []).slice(0, 400)));
          rec(id, title, claim, verdictOf(c), c);
        });
      }
    }

    // ── Cases this harness cannot run unattended ───────────────────────────────────────────────────────────────────
    if (want('FE-SS-014')) rec('FE-SS-014', 'Permission-controlled access', '', 'BLOCKED', [], 'Needs an SSO sign-in to the Smart Claim Overview as each role (adjuster, supervisor, no-access user, su); only one SSO identity is saved.');
    if (want('FE-SS-017')) rec('FE-SS-017', 'Large commercial auto file (100+ docs/notes)', '', 'BLOCKED', [], `No CA claim with 100+ documents/notes on ${TIER.toUpperCase()}; the DEV claims have none (documents need ImageRight).`);

    // ── Coverage Analysis tab (UC-2) captured for reference on the existing claim ─────────────────────────────────
    if (want('COV')) {
      await withClaim(browser, CLAIMS.existing, async ({ page, fr }) => {
        const cv = await ss.readCoverage(fr);
        await shot(page, 'COV-coverage-analysis');
        rec('COV', 'Coverage Analysis tab renders (reference, UC-2)', CLAIMS.existing, cv.done ? 'REVIEW' : 'FAIL', [check('Analysis finished', cv.done, 'report rendered', `${Math.round(cv.ms / 1000)}s`), check('Report content', null, 'coverage verdict per exposure', cv.raw.slice(0, 1500))]);
      });
    }
  } catch (e) {
    rec('RUN', 'Harness', '', /SSO_EXPIRED/.test(e.message) ? 'BLOCKED' : 'ERROR', [], e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ tier: TIER, at: new Date().toISOString(), claims: CLAIMS, results }, null, 1));
  await writeXlsx();
  const n = (v) => results.filter((r) => r.verdict === v).length;
  console.log(JSON.stringify({ out: OUT, PASS: n('PASS'), FAIL: n('FAIL'), REVIEW: n('REVIEW'), BLOCKED: n('BLOCKED'), ERROR: n('ERROR') }));
}

async function writeXlsx() {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Results');
  ws.columns = [{ header: 'Case', width: 12 }, { header: 'Title', width: 40 }, { header: 'Claim', width: 22 }, { header: 'Verdict', width: 10 }, { header: 'Notes', width: 80 }];
  const fill = { PASS: 'FFC6EFCE', FAIL: 'FFFFC7CE', REVIEW: 'FFFFEB9C', BLOCKED: 'FFD9D9D9', ERROR: 'FFFFC7CE' };
  for (const r of results) {
    const row = ws.addRow([r.id, r.title, r.claim, r.verdict, r.notes || r.checks.filter((c) => c.result !== 'PASS').map((c) => `${c.name}: ${c.result}`).join('; ')]);
    row.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill[r.verdict] || 'FFFFFFFF' } };
  }
  const wc = wb.addWorksheet('Checks');
  wc.columns = [{ header: 'Case', width: 12 }, { header: 'Check', width: 50 }, { header: 'Result', width: 10 }, { header: 'Expected', width: 45 }, { header: 'Actual', width: 100 }];
  for (const r of results) for (const c of r.checks) {
    const row = wc.addRow([r.id, c.name, c.result, c.expected, c.actual]);
    row.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill[c.result] || 'FFFFFFFF' } };
  }
  for (const w of [ws, wc]) { w.getRow(1).font = { bold: true }; w.views = [{ state: 'frozen', ySplit: 1 }]; w.eachRow((row) => { row.alignment = { vertical: 'top', wrapText: true }; }); }
  await wb.xlsx.writeFile(path.join(OUT, `SmartSummary_${TIER}_${stamp}.xlsx`));
}

run().catch((e) => { console.error(e); process.exit(1); });
