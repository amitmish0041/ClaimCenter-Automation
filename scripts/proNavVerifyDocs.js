#!/usr/bin/env node
/**
 * scripts/proNavVerifyDocs.js - for each reported ProNav failure, asks a question that makes ProNav cite the KMS document
 * the failure is about, clicks the source (it downloads the PDF), and searches the document for the failing state's
 * content. Proves (or disproves) "the document has the answer, ProNav did not retrieve it". Read-only on CC TEST.
 *
 *   node scripts/proNavVerifyDocs.js [--only 1,3] [--claim CA-PA-85-26-0748493]
 * Output: results/pronav/docverify/<stamp>/{verify.json, *.pdf, *.txt, *.png}
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
process.env.CC_ENV = 'cloud'; process.env.CC_TIER = 'test';
const { chromium } = require('playwright');
const base = require('../helpers/claimCenterBase');
const { openClaimViaSearch } = require('../helpers/financialClaimSearch');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); if (i < 0) return d; const v = process.argv[i + 1]; return v && !v.startsWith('--') ? v : true; };
const CLAIM = arg('claim', 'CA-PA-85-26-0748493');
const ONLY = arg('only') ? String(arg('only')).split(',').map(Number) : null;

// One probe per unique reported issue. `ask` = a question (and state filter) expected to make ProNav cite `doc`;
// `find` = what must be in the document for the state that failed (issue table states).
const PROBES = [
  { issue: 1, title: 'Fraud reporting - no content for the state', doc: /Fraud Compliance Guide/i,
    ask: 'What are the insurance fraud reporting requirements for insurers in Pennsylvania?', state: 'Pennsylvania',
    find: [{ state: 'Arizona', re: /Arizona[\s\S]{0,4000}?(report|fraud)/i }, { state: 'Ohio', re: /Ohio[\s\S]{0,4000}?(report|fraud)/i }, { state: 'Texas', re: /Texas[\s\S]{0,4000}?(report|fraud)/i }] },
  { issue: 2, title: 'Accept/deny deadline - no content for the state', doc: /Claims Handling|Unfair Trade/i,
    ask: 'How long does an insurer have to accept or deny a claim after receiving proof of loss in Arizona?', state: 'Arizona',
    find: [{ state: 'Colorado', re: /Colorado[\s\S]{0,6000}?(accept|den(y|ial)|deny)/i }, { state: 'Ohio', re: /Ohio[\s\S]{0,6000}?(accept|den(y|ial))/i }, { state: 'Wisconsin', re: /Wisconsin[\s\S]{0,6000}?(accept|den(y|ial))/i }] },
  { issue: 3, title: 'UM/UIM requirements - no content for the state', doc: /Uninsured|Underinsured/i,
    ask: 'What are the uninsured and underinsured motorist coverage requirements in Ohio?', state: 'Ohio',
    find: [{ state: 'South Carolina', re: /South Carolina[\s\S]{0,4000}?(uninsured|underinsured)/i }, { state: 'Virginia', re: /Virginia[\s\S]{0,4000}?(uninsured|underinsured)/i }, { state: 'Tennessee', re: /Tennessee[\s\S]{0,4000}?(uninsured|underinsured)/i }] },
  { issue: 4, title: 'Acknowledge deadline - no content for the state', doc: /Claims Handling|Unfair Trade/i,
    ask: 'What is the deadline to acknowledge receipt of a claim in Maryland?', state: 'Maryland',
    find: [{ state: 'Arizona', re: /Arizona[\s\S]{0,6000}?acknowledg/i }, { state: 'Colorado', re: /Colorado[\s\S]{0,6000}?acknowledg/i }, { state: 'Ohio', re: /Ohio[\s\S]{0,6000}?acknowledg/i }] },
  { issue: 5, title: 'PA statute of limitations - sources do not cover it', doc: /Suit Limitation|5524/i,
    ask: 'What does the Pennsylvania Suit Limitations job aid say about the time limit for a bodily injury lawsuit?', state: 'Pennsylvania',
    find: [{ state: 'Pennsylvania', re: /two years|2 years|5524/i }] },
  { issue: 6, title: 'Silver Series Plus - no PA content', doc: /Silver Series|CAD.?09/i,
    ask: 'What additional coverages does the Silver Series Plus Business Auto Coverage Enhancement Endorsement provide?', state: 'Pennsylvania', lob: 'Commercial Automobile',
    find: [{ state: 'Pennsylvania (endorsement content)', re: /Silver Series|coverage enhancement/i }] },
  { issue: 7, title: 'PA appraisal answer stops mid-sentence', doc: /0062|Chapter 62|Physical Damage/i,
    ask: 'What are the requirements for a motor vehicle physical damage appraisal in Pennsylvania?', state: 'Pennsylvania',
    find: [{ state: 'Pennsylvania', re: /apprais/i }], checkComplete: true },
];

async function proNav(page) {
  // The frame loads (and accepts typing) while the panel is collapsed, but its links can't be clicked: open it first.
  const w = await page.locator('#gw-right-panel').evaluate((e) => e.getBoundingClientRect().width).catch(() => 0);
  if (w < 100) { const vp = page.viewportSize(); await page.mouse.click(vp.width - 48, vp.height - 48); await page.waitForTimeout(4000); }
  for (let attempt = 0; attempt < 2; attempt++) {
    for (let i = 0; i < 20; i++) {
      const fr = page.frames().find((f) => /ui\.expert\.pronavigator\.ai/.test(f.url()));
      if (fr && await fr.locator('textarea').first().isVisible().catch(() => false)) return fr;
      await page.waitForTimeout(1000);
    }
    // Panel collapsed behind the floating ProNav button (bottom-right, 2026-12).
    const vp = page.viewportSize();
    await page.mouse.click(vp.width - 48, vp.height - 48);
    await page.locator('#gw-right-panel--minmax').first().click({ timeout: 2000 }).catch(() => {});
  }
  throw new Error('ProNavigator panel did not load');
}

async function chips(fr) { return fr.evaluate(() => [...document.querySelectorAll('button[class*="selectedFilterDropdown"]')].map((b) => b.innerText.trim())); }

async function setChip(page, fr, index, name) {
  const c = await chips(fr);
  if (c[index] && c[index].toLowerCase().startsWith(name.slice(0, 5).toLowerCase())) return;
  await fr.locator('button[class*="selectedFilterDropdown"]').nth(index).click(); await page.waitForTimeout(1200);
  await fr.getByText(name, { exact: true }).last().click(); await page.waitForTimeout(1200);
  await page.keyboard.press('Escape').catch(() => {}); await page.waitForTimeout(800);
}

async function ask(page, fr, p) {
  await fr.getByRole('button', { name: /Start a new thread/i }).first().click().catch(() => {});
  await page.waitForTimeout(1500);
  if (p.lob) await setChip(page, fr, 0, p.lob).catch(() => {});
  if (p.state) await setChip(page, fr, (await chips(fr)).length > 1 ? 1 : 0, p.state).catch(() => {});
  const used = await chips(fr);
  const box = fr.locator('textarea').first();
  await box.fill(p.ask); await box.press('Enter');
  let last = -1; let stable = 0;
  for (let i = 0; i < 180 && stable < 4; i++) {
    await page.waitForTimeout(1000);
    const t = await fr.evaluate(() => document.body.innerText);
    const done = /Answers are from official documents|Please confirm they apply/i.test(t) && !/Executing your query|Analyzing results|Searching the|Generating/i.test(t.slice(-1500));
    stable = done && t.length === last ? stable + 1 : 0; last = t.length;
  }
  const t = await fr.evaluate(() => document.body.innerText);
  const i = t.lastIndexOf(p.ask.slice(0, 40));
  const answer = (i >= 0 ? t.slice(i + p.ask.length) : t).trim();
  const src = answer.split(/\nSources:\s*\n/)[1] || '';
  const sources = src.split('\n').map((x) => x.trim()).filter((x) => x && !/^\d+\.$/.test(x) && !/^Answers are from|^Autom|^Penns|^Start a new|^Comm/i.test(x));
  return { answer, sources, chips: used };
}

function pdfText(file) {
  const out = file.replace(/\.pdf$/i, '.txt');
  try { execFileSync('pdftotext', ['-layout', file, out]); return fs.readFileSync(out, 'utf8'); } catch (e) { return ''; }
}

(async () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const OUT = path.join(__dirname, '..', 'results', 'pronav', 'docverify', stamp);
  fs.mkdirSync(OUT, { recursive: true });
  const b = await chromium.launch({ headless: !arg('headed') });
  const ctx = await b.newContext({ viewport: { width: 1700, height: 1050 }, acceptDownloads: true });
  const page = await ctx.newPage();
  await base.loginToClaimCenter(page);
  await openClaimViaSearch(page, CLAIM);
  await page.waitForTimeout(3000);
  let fr = await proNav(page);
  const results = [];
  for (const p of PROBES) {
    if (ONLY && !ONLY.includes(p.issue)) continue;
    const r = { issue: p.issue, title: p.title, asked: p.ask };
    try {
      const a = await ask(page, fr, p);
      Object.assign(r, { chips: a.chips, sources: a.sources, answerStart: a.answer.slice(0, 600), answerChars: a.answer.length });
      await page.screenshot({ path: path.join(OUT, `issue${p.issue}-answer.png`) });
      if (p.checkComplete) r.complete = /Sources:/.test(a.answer) && !/[a-z,]\s*$/i.test(a.answer.split(/\nSources:/)[0].trim());
      const srcName = a.sources.find((s) => p.doc.test(s));
      r.docCited = srcName || null;
      if (!srcName) { r.verdict = 'NOT CITED'; r.note = `ProNav did not cite a matching document (cited: ${a.sources.join(' | ') || 'none'})`; }
      else {
        const dl = page.waitForEvent('download', { timeout: 45000 }).catch(() => null);
        const key = srcName.slice(0, 30);
        const link = fr.locator('a').filter({ hasText: key }).last();
        if (await link.count()) await link.click({ timeout: 15000 });
        else await fr.getByText(key).last().click({ timeout: 15000 });
        const d = await dl;
        if (!d) { r.verdict = 'NO DOWNLOAD'; r.note = 'Clicking the source did not download the document'; }
        else {
          const file = path.join(OUT, `issue${p.issue} - ${d.suggestedFilename()}`.replace(/[<>:"|?*]/g, '_'));
          await d.saveAs(file);
          r.file = path.basename(file);
          const txt = /\.pdf$/i.test(file) ? pdfText(file) : '';
          r.docChars = txt.length;
          r.found = p.find.map((f) => {
            const m = txt.match(f.re);
            return { state: f.state, found: !!m, excerpt: m ? m[0].slice(-400).replace(/\s+/g, ' ').trim() : '' };
          });
          r.verdict = !txt ? 'DOC NOT READABLE' : r.found.every((f) => f.found) ? 'DOC HAS CONTENT' : r.found.some((f) => f.found) ? 'PARTIAL' : 'DOC LACKS CONTENT';
        }
      }
    } catch (e) {
      r.verdict = 'ERROR'; r.note = e.message.split('\n')[0];
      try { await page.goto(base.BASE_URL, { waitUntil: 'domcontentloaded' }); await openClaimViaSearch(page, CLAIM); await page.waitForTimeout(3000); fr = await proNav(page); } catch (_) { /* next probe reports */ }
    }
    results.push(r);
    console.log(`issue ${p.issue}: ${r.verdict}${r.docCited ? ' - ' + r.docCited : ''}`);
    fs.writeFileSync(path.join(OUT, 'verify.json'), JSON.stringify(results, null, 1));
  }
  await b.close();
  console.log('OUT', OUT);
})().catch((e) => { console.error(e); process.exit(1); });
