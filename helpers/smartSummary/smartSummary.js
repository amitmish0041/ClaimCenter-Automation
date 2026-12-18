'use strict';
/**
 * helpers/smartSummary/smartSummary.js - drives the Smart Claim Overview (Guidewire AI "Claim Summarizer",
 * a Jutro app embedded in an iframe on the claim's Summary > Smart Claim Overview screen).
 *
 * Auth: ClaimCenter itself uses a normal login (CC_DEV_USER/CC_DEV_PASS for DEV, CC_USER/CC_PASS otherwise);
 * only the Summarizer iframe needs SSO. That SSO session is captured once, headed, by
 * scripts/smartSummarySso.js into ~/.claimcenter-runner/cc-cloud-sso-<tier>.json and reused here.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');

const TIER = () => (process.env.CC_TIER || 'dev').toLowerCase();
const ccUrl = () => `https://cc-${TIER()}-dngldev.donegal.beta5-andromeda.guidewire.net/ClaimCenter.do`;
const sessionFile = () => path.join(os.homedir(), '.claimcenter-runner', `cc-cloud-sso-${TIER()}.json`);

// FE testing always runs as the user's own login, never the shared benjsmit account: point the default CC login
// (used by claimCenterBase re-authentication after a session expiry/restart) at CC_TEST_* / CC_DEV_*.
try { require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true }); } catch (_) { /* optional */ }
{
  const own = TIER() === 'dev' ? ['CC_DEV_USER', 'CC_DEV_PASS'] : ['CC_TEST_USER', 'CC_TEST_PASS'];
  if (process.env[own[0]] && process.env[own[1]]) { process.env.CC_USER = process.env[own[0]]; process.env.CC_PASS = process.env[own[1]]; }
}
const creds = () => (TIER() === 'dev'
  ? { user: process.env.CC_DEV_USER, pass: process.env.CC_DEV_PASS }
  : { user: process.env.CC_TEST_USER || process.env.CC_USER, pass: process.env.CC_TEST_PASS || process.env.CC_PASS });
const SSO_URL = /okta\.com|sso\.donegalgroup|login\.microsoftonline|\/authorize\b|saml/i;

/** New browser context with the saved SSO session; throws a clear error if it was never captured. */
async function newContext(browser) {
  const f = sessionFile();
  if (!fs.existsSync(f)) throw new Error(`No Smart Claim Overview SSO session for ${TIER()} - run scripts/smartSummarySso.js headed first`);
  return browser.newContext({ storageState: f, viewport: { width: 1920, height: 1080 }, acceptDownloads: true });
}

async function saveSession(ctx) { await ctx.storageState({ path: sessionFile() }).catch(() => {}); }

/** Log in to ClaimCenter (if the login page shows) and open the claim. */
async function openClaim(page, claimNumber) {
  const { loginToClaimCenter, openExistingClaim } = require('../claimCenterBase');
  if (!/ClaimCenter\.do/.test(page.url())) { await page.goto(ccUrl()); await page.waitForTimeout(3000); }
  if (await page.locator('input[type=password]').count()) {
    const c = creds();
    await loginToClaimCenter(page, c.user, c.pass);
    await page.waitForTimeout(2000);
  }
  // Claim search keeps the last criteria (policy #, organization name ...), which can hide the claim: Reset first.
  await page.getByText('Search', { exact: true }).first().click().catch(() => {});
  await page.waitForTimeout(2500);
  await page.getByText('Reset', { exact: true }).last().click({ timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(2000);
  const field = page.getByRole('textbox', { name: 'Claim #' });
  if (await field.isVisible().catch(() => false)) {
    await field.fill(claimNumber);
    await page.getByText('Search', { exact: true }).last().click();
    const link = page.locator('[id^="ClaimSearch-ClaimSearchScreen-ClaimSearchResultsLV-"][id$="-ClaimNumber_button"], [id^="ClaimSearch-ClaimSearchScreen-ClaimSearchResultsLV-"][id$="-ClaimNumber"]').first();
    if (await link.waitFor({ timeout: 20000 }).then(() => true).catch(() => false)) {
      await link.click();
      await page.locator('[id$="ClaimInfoBar"]').first().waitFor({ timeout: 30000 }).catch(() => {});
      if ((await page.locator('[id$="ClaimInfoBar"]').first().innerText().catch(() => '')).includes(claimNumber)) return;
    }
  }
  await openExistingClaim(page, claimNumber);
}

/** The Summarizer iframe (Jutro app). */
function summarizerFrame(page) {
  return page.frames().find((f) => /gwjutro/.test(f.url())) || null;
}

/** Summary > Smart Claim Overview; waits for the Summarizer to render. Returns the frame. Throws SSO_EXPIRED if the iframe is on a sign-in page. */
async function openSummarizer(page, { timeout = 60000 } = {}) {
  await page.getByText('Smart Claim Overview', { exact: true }).first().click();
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const fr = summarizerFrame(page);
    // A silent token-refresh frame can point at the SSO host while the session is fine: only call it expired when the
    // Summarizer still hasn't rendered after 25 s and a sign-in form is actually visible.
    if (Date.now() - t0 > 25000 && !(fr && await fr.locator('[role=tab]').first().isVisible().catch(() => false))) {
      for (const f of page.frames().filter((x) => SSO_URL.test(x.url()))) {
        if (await f.locator('input[type=password], input[name=identifier], input[name=username]').first().isVisible().catch(() => false)) {
          throw new Error('SSO_EXPIRED: the Smart Claim Overview asked for an SSO sign-in - re-run scripts/smartSummarySso.js');
        }
      }
    }
    if (fr &&await fr.locator('[role=tab]').first().isVisible().catch(() => false)) {
      await fr.locator('text=/High Level Facts|Claim Summary|No .* found|Analyzing/i').first().waitFor({ timeout: 30000 }).catch(() => {});
      return fr;
    }
    await page.waitForTimeout(1500);
  }
  throw new Error('Smart Claim Overview did not load within ' + timeout / 1000 + 's');
}

async function tab(fr, name) {
  const t = fr.getByRole('tab', { name, exact: true });
  const disabled = await t.isDisabled().catch(() => false) || (await t.getAttribute('aria-disabled').catch(() => null)) === 'true';
  if (disabled) return false;
  await t.click({ timeout: 10000 });
  await fr.page().waitForTimeout(2500);
  return true;
}

const text = async (fr) => (await fr.locator('body').innerText().catch(() => '')).replace(/\r/g, '');
const between = (s, a, b) => { const i = s.indexOf(a); if (i < 0) return ''; const j = b ? s.indexOf(b, i + a.length) : -1; return s.slice(i + a.length, j < 0 ? undefined : j).trim(); };

/** Overview tab, parsed. */
async function readOverview(fr) {
  await tab(fr, 'Overview');
  await fr.locator('text=/Claim Summary/').first().waitFor({ timeout: 30000 }).catch(() => {});
  const s = await text(fr);
  const num = (re) => { const m = s.match(re); return m ? Number(m[1]) : null; };
  const info = between(s, 'Claim Info', 'Claim Intel Signals');
  const field = (label, next) => between(info, label + '\n', next ? '\n' + next : null).split('\n')[0]?.trim() || '';
  const summary = between(s, 'Claim Summary', 'Guidewire AI can make mistakes');
  const status = (summary.match(/^(Up to date|Out of date|Generating[^\n]*|Not generated[^\n]*|Failed[^\n]*|Stale[^\n]*)/im) || [])[1] || (summary.split('\n')[0] || '').trim();
  return {
    raw: s,
    vehicles: num(/Vehicles involved:\s*(\d+)/i),
    services: num(/Services started:\s*(\d+)/i),
    injuries: num(/Injuries involved:\s*(\d+)/i),
    insured: (info.match(/Insured:\s*([^\n]+)/) || [])[1]?.trim() || '',
    policyNumber: field('Policy Number'),
    lossCause: (between(info, 'Loss Cause', 'Date of Loss').split('\n').filter(Boolean).slice(-3).join(' ')),
    dateOfLoss: (s.match(/Date of Loss\s*\n(?:[^\n]*\n){0,3}?([A-Z][a-z]{2} \d{1,2}, \d{4})/) || [])[1] || '',
    lossLocation: between(info, 'Loss Location', 'Claim Reserves').replace(/\n/g, ' ').trim(),
    reserves: (info.match(/Claim Reserves\s*\n?[^$]*(\$[\d,.]+)/) || [])[1] || '',
    intelSignals: between(s, 'Claim Intel Signals', 'Claim Summary'),
    summaryStatus: status,
    whatHappened: between(summary, 'What happened', 'Generated '),
    summaryText: summary,
    generatedAt: (s.match(/Generated ([A-Z][a-z]+ \d{1,2}, \d{4} at [\d:]+ [AP]M)/) || [])[1] || '',
    regenerateEnabled: await fr.getByRole('button', { name: 'Regenerate' }).isEnabled().catch(() => false),
  };
}

/** Click Regenerate and wait until the "Generated ..." stamp changes or the status settles. */
async function regenerate(fr, { timeout = 240000 } = {}) {
  const before = await readOverview(fr);
  const btn = fr.getByRole('button', { name: 'Regenerate' });
  if (!await btn.isEnabled().catch(() => false)) return { clicked: false, before, after: before, statuses: [] };
  await btn.click();
  const statuses = [];
  const t0 = Date.now();
  let after = before;
  while (Date.now() - t0 < timeout) {
    await fr.page().waitForTimeout(5000);
    after = await readOverview(fr);
    if (!statuses.includes(after.summaryStatus)) statuses.push(after.summaryStatus);
    if (!/generat|progress|pending/i.test(after.summaryStatus) && (after.generatedAt !== before.generatedAt || Date.now() - t0 > 30000)) break;
  }
  return { clicked: true, before, after, statuses, ms: Date.now() - t0 };
}

/** Documents tab: rows of the document grid + generated summaries list. */
/** IR doc type code -> the category the business uses (PR police, EST/APPR vehicle damage, MEDR/CWMR medical). */
const IR_CATEGORY = { PR: 'police report', EST: 'vehicle damage report repair estimate', APPR: 'vehicle damage report appraisal estimate', MEDR: 'medical report', CWMR: 'medical report' };

/** The Documents tab groups documents by type (collapsed): expand every group so the document rows are available. */
async function expandAllGroups(fr) {
  for (let k = 0; k < 20; k++) {
    const t = fr.locator('button.rae__DocumentsPage__expandToggle[aria-label^="Expand"]');
    if (!(await t.count())) break;
    await t.first().click({ force: true }).catch(() => {});
    await fr.page().waitForTimeout(600);
  }
}

/** One entry per document: { g: group index, r: row index, group, name, type (IR code), status, text }. */
async function docRows(fr) {
  await expandAllGroups(fr);
  return fr.locator('.rae__DocumentsPage__groupSection').evaluateAll((secs) => secs.flatMap((sec, g) => {
    const group = (sec.querySelector('.rae__DocumentsPage__groupName') || {}).innerText || '';
    return [...sec.querySelectorAll('tbody tr')].map((tr, r) => {
      const c = [...tr.querySelectorAll('td')].map((td) => td.innerText.trim());
      return { g, r, group, cells: c };
    });
  })).then((rows) => rows.map((x) => {
    const [name = '', type = '', when = '', by = '', ver = '', status = ''] = x.cells.filter(Boolean).length >= 6 ? x.cells.filter((c, i) => i > 0 || c) : x.cells;
    const cat = IR_CATEGORY[type.toUpperCase()] || '';
    return { g: x.g, r: x.r, group: x.group, name, type, when, by, ver, status, text: [x.group, name, type, cat, when, by, ver, status].join(' | ') };
  }));
}

async function readDocuments(fr) {
  await tab(fr, 'Documents');
  // The document list loads slowly (up to ~20 s): wait for the groups or the explicit "No documents found".
  for (let i = 0; i < 12; i++) {
    await fr.page().waitForTimeout(2000);
    const cur = await text(fr);
    if (/No documents found/i.test(cur) || (await fr.locator('.rae__DocumentsPage__groupSection').count()) > 0) break;
  }
  const s = await text(fr);
  const none = /No documents found/i.test(s);
  const docs = none ? [] : await docRows(fr);
  return { raw: s, none, rows: docs.map((d) => d.text), docs, groups: [...new Set(docs.map((d) => d.group))], generated: between(await text(fr), 'Generated summaries', null) };
}

/** Select documents whose row text matches `match` (RegExp) and click Summarize; waits for a generated summary. */
async function summarizeDocuments(fr, match, { timeout = 300000, limit = Infinity } = {}) {
  await tab(fr, 'Documents');
  await fr.page().waitForTimeout(3000);
  const docs = await docRows(fr);
  const secs = fr.locator('.rae__DocumentsPage__groupSection');
  let picked = 0;
  for (const d of docs) {
    if (picked >= limit || !match.test(d.text)) continue;
    const cb = secs.nth(d.g).locator('tbody tr').nth(d.r).locator('input[type=checkbox]').first();
    if (await cb.count()) { await cb.click({ force: true }).catch(() => {}); picked++; }
  }
  if (!picked) return { picked: 0 };
  await fr.page().waitForTimeout(1000);
  const sel = (await text(fr)).match(/(\d+) documents? selected/i);
  const before = (await readDocuments(fr)).generated;
  const btn = fr.getByRole('button', { name: 'Summarize', exact: true }).first();
  if (!(await btn.isEnabled().catch(() => false))) return { picked, selected: sel ? Number(sel[1]) : 0, clickFailed: true };
  await btn.click();
  const t0 = Date.now();
  let after = before;
  while (Date.now() - t0 < timeout) {
    await fr.page().waitForTimeout(6000);
    after = (await readDocuments(fr)).generated;
    if (after !== before && !/generating|in progress|pending/i.test(after)) break;
  }
  return { picked, selected: sel ? Number(sel[1]) : picked, before, after, ms: Date.now() - t0 };
}

/** Document Summary tab (enabled only once a document summary exists). */
async function readDocumentSummary(fr) {
  const ok = await tab(fr, 'Document Summary');
  if (!ok) return { enabled: false, raw: '' };
  // The summary text is fetched after the tab opens: wait while it loads, and retry once if it reports a failure.
  let s = '';
  for (let i = 0; i < 30; i++) {
    await fr.page().waitForTimeout(3000);
    s = await text(fr);
    if (/Failed to load AI summary/i.test(s) && i === 6) { await tab(fr, 'Documents'); await tab(fr, 'Document Summary'); }
    if (!/loading|generating|please wait/i.test(s) && s.replace(/Skip to.*|Overview|Documents|Document Summary|Coverage Analysis|Print \/ Export to PDF/g, '').trim().length > 20 && !/Failed to load AI summary/i.test(s)) break;
  }
  const links = await fr.locator('a').evaluateAll((as) => as.map((a) => ({ text: a.innerText.trim(), href: a.href })).filter((a) => a.text));
  return { enabled: true, raw: s, links };
}

/** Coverage Analysis tab; waits for "Analyzing coverage..." to finish. */
async function readCoverage(fr, { timeout = 240000 } = {}) {
  await tab(fr, 'Coverage Analysis');
  const t0 = Date.now();
  let s = '';
  while (Date.now() - t0 < timeout) {
    s = await text(fr);
    if (!/Analyzing coverage/i.test(s)) break;
    await fr.page().waitForTimeout(5000);
  }
  return { raw: s, done: !/Analyzing coverage/i.test(s), ms: Date.now() - t0 };
}

/** Actions > Note: adds a claim note (NewNoteWorksheet). Returns true when the worksheet closed. */
async function addNote(page, { subject, body, topic } = {}) {
  await page.locator('[id$="ClaimMenuActions"]').first().click();
  await page.waitForTimeout(1200);
  await page.getByText('Note', { exact: true }).first().click();
  const bodyBox = page.locator('[name="NewNoteWorksheet-NewNoteScreen-NoteDetailDV-Body"]');
  await bodyBox.waitFor({ timeout: 20000 });
  const topicSel = page.locator('[name="NewNoteWorksheet-NewNoteScreen-NoteDetailDV-Topic"]');
  if (topic) await topicSel.selectOption({ label: topic }).catch(() => {});
  else {
    const opts = await topicSel.locator('option').allInnerTexts().catch(() => []);
    const pick = opts.find((o) => /general/i.test(o)) || opts.find((o) => o && !/none/i.test(o));
    if (pick) await topicSel.selectOption({ label: pick }).catch(() => {});
  }
  if (subject) await page.locator('[name="NewNoteWorksheet-NewNoteScreen-NoteDetailDV-Subject"]').fill(subject);
  await bodyBox.fill(body || '');
  await page.getByText('Update', { exact: true }).last().click();
  return bodyBox.waitFor({ state: 'detached', timeout: 20000 }).then(() => true).catch(() => false);
}

/** Claim > Loss Details: description, loss time, loss cause (source of truth for the fact check). */
async function claimLossDetails(page) {
  await page.getByText('Loss Details', { exact: true }).first().click();
  await page.waitForTimeout(4000);
  const t = await page.locator('body').innerText();
  const after = (label) => { const m = t.match(new RegExp('\\n' + label + '\\n([^\\n]+)')); return m ? m[1].trim() : ''; };
  return { description: after('Description'), lossTime: after('Loss Time'), lossCause: after('Loss Cause'), assignmentType: after('Assignment Type') };
}

/** CC claim header facts (source of truth for the fact check). */
async function claimHeader(page) {
  const h = await page.locator('#Claim-ClaimInfoBar, [id$="ClaimInfoBar"]').first().innerText().catch(() => '');
  const g = (re) => (h.match(re) || [])[1]?.trim() || '';
  return { raw: h, policy: g(/Pol:\s*(\S+)/), claim: g(/Claim:\s*(\S+)/), insured: g(/Ins:\s*([^\n]+?)\s*(?:DoL:|\n|$)/), dol: g(/DoL:\s*(\S+)/), status: g(/St:\s*(\S+)/) };
}

module.exports = { ccUrl, sessionFile, newContext, saveSession, openClaim, openSummarizer, summarizerFrame, readOverview, regenerate, readDocuments, summarizeDocuments, readDocumentSummary, readCoverage, claimHeader, claimLossDetails, addNote, tab, text };
