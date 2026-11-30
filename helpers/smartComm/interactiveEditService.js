/**
 * helpers/smartComm/interactiveEditService.js
 * Drives a SmartCOMM "Interactive" document session from ClaimCenter's Create tab: click Interactive,
 * get past the Azure SSO popup, edit/verify merge fields per the Claims_Attributes_Data_Dictionary,
 * Save Changes, Complete Document, and read the Document Properties Identifier (the S3 lookup key —
 * see helpers/s3Download/s3AdminService.js, CONFIRMED live 2026-09-28 that this Identifier is exactly
 * the S3 PDF's filename under ClaimCenter Inbound Pending > smartcomm).
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════════════
 * Field-detection/editing CONFIRMED live 2026-09-28 (DIG103, after a saved Azure session removed the need
 * for a human at login — see azureSessionStore.js): the actual document content is NOT in the main
 * ClaimCenter page at all, but in a same-origin iframe at .../platform/draft-editor/draft-editor.jsp
 * (a "Thunderhead"-branded editor — CONFIRMED by its own "th-*" class names), which itself only finishes
 * populating a moment after the outer "Authenticating..." placeholder clears (CONFIRMED: it shows its own
 * "Loading in progress" text first). Inside that frame:
 *   - a merge field is `<span class="th-data-value">[value]</span>` (LOCKED) or
 *     `<span class="th-data-value-editable">[value]</span>` (editable) — CONFIRMED this distinction is
 *     actually enforced, not just styling: a locked span sits under an overlay (`.th-line-selection`) that
 *     blocks pointer events, and double-clicking one dispatches fine but opens no edit UI and changes
 *     nothing; an editable span's double-click opens `div.th-dataItemInlineEditor` containing a real
 *     `input#th-inlineEditor-string-textbox` (other data types likely get a different inline-editor id —
 *     unconfirmed) whose `aria-label` (e.g. "insuredName string") reveals the field's real, technical
 *     attribute name — filling that input and pressing Enter commits the change (the OLD span element is
 *     then replaced by a new one carrying the updated text, so anything holding a reference to the old
 *     element/id must re-query afterward). Escape closes the popup without committing, confirmed safe for
 *     probing a field's identity without actually changing it.
 *   - That aria-label technical name (e.g. "insuredName") does NOT reliably match the data dictionary's own
 *     "Template Attribute Name" column (e.g. "PolicyInsured" for the dictionary's "Insured Name" row) —
 *     CONFIRMED live, not assumed — so this deliberately does NOT try to auto-map a field to a named
 *     dictionary row. The dictionary's Yes/No is BA intent; the editor's own th-data-value(-editable) class
 *     is implemented reality; the two are reported side by side for a human to reconcile, rather than
 *     forcing a possibly-wrong automatic match.
 *   - Not confirmed yet: how non-text data types (dates, the "Apply Medical Letterhead?" Yes/No choice,
 *     which CONFIRMED live renders in a separate right-hand "Choices" panel with real radio buttons, not
 *     inline in the document body at all) are edited. Only the plain-text `th-inlineEditor-string-textbox`
 *     path is implemented; a field whose double-click doesn't produce that specific input is reported
 *     BLOCKED ("unrecognized editor UI"), not guessed at.
 * Everything from Save Changes onward (this file's sections 4-5) is STILL the original first-draft guess —
 * not yet exercised past a successful field edit.
 * ══════════════════════════════════════════════════════════════════════════════════════════════════
 */
'use strict';
const fs = require('fs');
const path = require('path');
const azureSessionStore = require('./azureSessionStore');

const DIAG_DIR = path.join(__dirname, '..', '..', 'results', 'smartComm', 'interactive-diagnostics');

// Captures a screenshot + a light text/button dump at a named step — Playwright's own end-of-test
// screenshot only reflects whatever the LAST scenario happened to be doing (CONFIRMED live 2026-09-28: a
// 3-scenario run's failure screenshot showed scenario 3's unrelated login timeout, not scenario 1's actual
// "Document Properties never appeared" failure), so anything worth debugging later needs its own capture
// at the moment it happens, tagged with which scenario/step it was.
async function saveDiagnostic(page, label) {
  try {
    fs.mkdirSync(DIAG_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const base = path.join(DIAG_DIR, `${label}_${stamp}`);
    // An error banner sits at the top of the bottom panel and was scrolled out of the screenshot (DIG179 2026-11-16, user):
    // scroll it into view first, and save the banner on its own too.
    const errGroup = page.getByRole('group', { name: /^Errors/i }).first();
    const hasErr = await errGroup.isVisible().catch(() => false);
    if (hasErr) await errGroup.scrollIntoViewIfNeeded().catch(() => {});
    await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
    if (hasErr) await errGroup.screenshot({ path: `${base}_error.png` }).catch(() => {});
    const dump = await page.evaluate(() => {
      const vis = (e) => e.offsetParent !== null;
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(vis)
        .map((b) => (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
      const errorish = Array.from(document.querySelectorAll('*')).filter((e) => vis(e) && e.children.length < 6 &&
        /error|warning|required|invalid/i.test(e.className || '') && (e.textContent || '').trim().length < 400)
        .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
      return { bodyText: (document.body.innerText || '').slice(0, 3000), buttons: [...new Set(buttons)], errorish: [...new Set(errorish)] };
    }).catch((e) => ({ error: e.message }));
    fs.writeFileSync(`${base}.json`, JSON.stringify(dump, null, 1));
    return base;
  } catch (e) {
    return null;
  }
}

// CONFIRMED live 2026-09-28: both "Save Changes" and "Complete Document" raise a NATIVE browser
// window.confirm() dialog (e.g. "Complete this draft? Any unsaved changes will be lost." / OK / Cancel) —
// not a DOM-rendered popup, so dismissAnyPopups() (a getByRole('button') search) can never see it.
// Playwright's default behaviour for an unhandled native dialog is to silently DISMISS it (equivalent to
// clicking Cancel) — which is exactly why Save Changes looked like it "did nothing" and Complete Document
// never reached Document Properties: every confirmation was being auto-rejected before this code ever knew
// it existed. Installs one page-level handler that accepts (clicks OK on) every dialog for the rest of this
// page's life; idempotent (removes any prior listener first) so re-entering this flow across scenarios on
// the same shared `page` never stacks duplicate handlers.
function installDialogAutoAccept(page, { log = console.log } = {}) {
  page.removeAllListeners('dialog');
  page.on('dialog', async (dialog) => {
    log(`[Interactive] Native dialog ("${dialog.type()}"): "${dialog.message()}" — accepting.`);
    await dialog.accept().catch((e) => log(`[Interactive] Could not accept the dialog: ${e.message}`));
  });
}

// ── 1. Interactive button -> Azure SSO popup -> wait for a human to finish sign-in ──────────────────
async function clickInteractiveAndWaitForEditor(page, context, { log = console.log, timeoutMs = 360000, scenarioId = 'scenario', onPopup } = {}) {
  installDialogAutoAccept(page, { log });
  // Try a previously-saved session first — if it's still valid, the popup below may resolve on its own
  // without ever showing a login prompt. See azureSessionStore.js for why this is needed at all (each
  // scenario's own ClaimCenter re-login wipes cookies, Azure's session included).
  await azureSessionStore.loadIntoContext(context, { log });

  // CONFIRMED live 2026-09-28: with a valid saved session, the whole OAuth exchange can complete inside
  // this popup in well under a second and it then CLOSES ITSELF (normal behaviour for a popup-based OAuth
  // relay once it has relayed a result) — every popup call below must tolerate that, since the popup
  // closing is a SUCCESS signal here, not an error. The real "did this work" signal was always the MAIN
  // page (checked further down); nothing past this point depends on the popup still being open.
  const popupPromise = context.waitForEvent('page', { timeout: 20000 });
  await page.getByRole('button', { name: 'Interactive', exact: true }).click();
  const popup = await popupPromise.catch(() => null);
  // Optional hook: lets a caller learn about the Microsoft sign-in popup as soon as it opens (this is where the
  // actual email/password/MFA fields render during the sign-in wait, not the main page, which just shows
  // "Authenticating..."). Fired once, here, since the popup reference never changes after this. Currently no
  // caller passes onPopup; kept as a no-cost extension point.
  if (popup && !popup.isClosed() && onPopup) onPopup(popup);
  if (popup && !popup.isClosed()) {
    await popup.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    if (!popup.isClosed()) {
      await popup.waitForTimeout(1500).catch(() => {});
    }
  }
  if (popup && !popup.isClosed()) {
    const azureBtn = popup.getByText('AZURE SSO', { exact: true }).first();
    const azureVisible = await azureBtn.isVisible().catch(() => false);
    if (azureVisible) {
      await azureBtn.click().catch((e) => log(`[Interactive] AZURE SSO click didn't land (popup may have just closed on its own): ${e.message}`));
    } else if (!popup.isClosed()) {
      log('[Interactive] No "AZURE SSO" button on the SmartCOMM login screen — it may already be past login, or the page differs from what this was built against.');
    }
  } else {
    log('[Interactive] Popup closed itself almost immediately — likely the saved session let sign-in complete silently. Checking the main page…');
  }

  log(`[Interactive] Waiting up to ${Math.round(timeoutMs / 1000)}s for sign-in to complete in the popup window — ` +
    'complete your Microsoft email/password/MFA there now if prompted.');
  // CONFIRMED live 2026-09-28: the south panel's Close/Save Changes/Complete Document button bar renders
  // IMMEDIATELY on clicking Interactive, well before login finishes — the content area underneath is a
  // same-origin SmartCOMM iframe (.../platform/sso/login/popup?state=...) showing a placeholder
  // "Authenticating... Please ensure that your browser's pop-up blocker is disabled" until the popup's
  // OAuth flow completes, then presumably navigates itself to the real draft-editor page (see that iframe's
  // own "state" query param). So button-visibility on the MAIN page alone is a false-positive "ready"
  // signal, and the "Authenticating..." text lives in that iframe, invisible to a page-level text search —
  // check every frame, not just the main one.
  const completeBtn = page.getByRole('button', { name: 'Complete Document', exact: true });
  // A template/user that needs sign-off shows "Request Approval" in that same slot instead — CONFIRMED live
  // 2026-10-14 (DIG52, all three users): the editor was loaded and signed in, but with no "Complete Document"
  // this loop waited out its full 6 minutes per scenario and blamed sign-in. Either button means "loaded".
  const approvalBtn = page.getByRole('button', { name: 'Request Approval', exact: true });
  const deadline = Date.now() + timeoutMs;
  let lastNudge = Date.now();
  while (Date.now() < deadline) {
    const stillAuthenticating = (await Promise.all(
      page.frames().map((f) => f.evaluate(() => /Authenticating/i.test(document.body ? document.body.innerText || '' : '')).catch(() => false))
    )).some(Boolean);
    const ready = !stillAuthenticating && (await completeBtn.isVisible().catch(() => false) || await approvalBtn.isVisible().catch(() => false));
    if (ready) {
      log(`[Interactive] Editor loaded (${await completeBtn.isVisible().catch(() => false) ? 'Complete Document' : 'Request Approval'} visible, "Authenticating..." gone) — continuing.`);
      // Capture whatever cookies just got this scenario in, so the NEXT scenario/template/run can skip
      // the login prompt entirely if Azure's session is still valid by then.
      await azureSessionStore.saveFromContext(context, { log });
      return;
    }
    // ClaimCenter's own error banner instead of an editor — CONFIRMED live 2026-10-14 (DIG149): "Read timed out
    // executing POST .../igsmartcomm.../api/document/createDraftDocument" — SmartCOMM never created the draft,
    // so no editor (and no sign-in) was ever coming; waiting out the full timeout only to report "sign-in"
    // hid the real cause. Fail at once with ClaimCenter's own text.
    const errorBanner = page.getByRole('group', { name: /^Errors/i }).first();
    if (await errorBanner.isVisible().catch(() => false)) {
      const msg = (await errorBanner.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      const diagPath = await saveDiagnostic(page, `${scenarioId}_interactiveError`);
      throw new Error(`INTERACTIVE_SMARTCOMM_ERROR: ClaimCenter reported an error instead of opening the SmartCOMM editor — ${msg || '(error text unavailable)'}${diagPath ? ` (diagnostic: ${diagPath}.png)` : ''}`);
    }
    if (Date.now() - lastNudge > 30000) {
      log(`[Interactive] Still waiting for sign-in… (${Math.round((deadline - Date.now()) / 1000)}s left)`);
      lastNudge = Date.now();
    }
    await page.waitForTimeout(1000);
  }
  const diagPath = await saveDiagnostic(page, `${scenarioId}_loginTimeout`);
  throw new Error(
    `INTERACTIVE_LOGIN_TIMEOUT: still showing "Authenticating..." (or no Complete Document button) ${Math.round(timeoutMs / 1000)}s after clicking Interactive. ` +
    `Either sign-in was not completed in time, or the editor loaded with different markup than expected.${diagPath ? ` Diagnostic saved: ${diagPath}.png / .json` : ''}`
  );
}

// ── 2. Find the draft-editor iframe, wait for it to finish its OWN internal load ────────────────────
// CONFIRMED live: distinct from clickInteractiveAndWaitForEditor's "Authenticating..." wait — this frame
// keeps showing its own "Loading in progress" placeholder for a few more seconds after that.
async function getEditorFrame(page, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frame = page.frames().find((f) => f.url().includes('/draft-editor/'));
    if (frame) {
      const text = await frame.evaluate(() => (document.body ? document.body.innerText || '' : '')).catch(() => '');
      if (text && !/Loading in progress/i.test(text)) return frame;
    }
    await page.waitForTimeout(1000);
  }
  throw new Error('INTERACTIVE_EDITOR_FRAME_NOT_FOUND: the draft-editor iframe never appeared or never finished loading.');
}

// ── 2b. The "Choices" panel: non-inline questions (e.g. "Apply Medical Letterhead?", "Claimant Name") that
// drive which conditional content/header gets applied — CONFIRMED live these exist and render as real radio
// buttons/checkboxes in a separate right-hand panel, NOT as inline merge-field spans in the document body
// (see file header); editing them was never implemented before now. FIRST-DRAFT, not yet exercised live:
// generic radio-group/checkbox scan rather than a selector tied to a specific "Choices" heading, since the
// panel's own DOM hasn't been inspected directly. Two question shapes, both answered "yes"/checked: a
// two-option radio group labeled exactly "Yes"/"No" (clicks "Yes" if not already selected), and a standalone
// checkbox (e.g. a full-catalog scan 2026-10-02 found "Claimant Name" is this shape on 10 templates —
// checked, not a yes/no choice at all) — checked if not already checked. Deliberately caller-choice of `root`
// (the main `page` or the draft-editor `frame`) since it isn't yet confirmed which one actually hosts this
// panel; call with both and let whichever one has no matches be a harmless no-op. Never throws — a template
// with no such panel at all should proceed completely normally.
async function scanChoicesOnce(root) {
  return root.evaluate(() => {
    const clean = (t) => (t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const labelFor = (el) => {
      const aria = el.getAttribute('aria-label');
      if (aria) return clean(aria);
      if (el.id) {
        const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lab) return clean(lab.textContent);
      }
      const parentLabel = el.closest('label');
      if (parentLabel) return clean(parentLabel.textContent);
      return clean((el.nextElementSibling && el.nextElementSibling.textContent) || (el.parentElement && el.parentElement.textContent) || '');
    };
    // CONFIRMED live 2026-10-02 (DIG181): the question text isn't rendered as visible DOM text anywhere near
    // the radio group at all — it's embedded directly in each radio input's own `name` attribute (the trailing
    // "-1"/"-2"/etc. is the option index, not a per-question id — every option in the same group carries the
    // same question segment). Far more reliable than the DOM-text fallbacks below, which were guessing at a
    // layout this widget doesn't actually use — tried first, before those.
    // CONFIRMED live 2026-10-06 (DIG36): the real separator is an UNDERSCORE ("th_choice_Apply Medical
    // Letterhead?-1", "th_choice_Select Language to display in Paragraph-2") with the question text already
    // human-readable (spaces and punctuation intact, no camelCase blob to split) — not the hyphenated
    // "th-choice-list-ApplyMedicalLetterhead?-1" this originally assumed, which never matched live and
    // silently fell through to the DOM-text fallback for every single choice. Handles both forms.
    const nameAttrQuestion = (nameAttr) => {
      const m = String(nameAttr || '').match(/^th[_-]choice[_-](?:list[_-])?(.+?)-\d+$/);
      return m ? m[1].replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim() : '';
    };
    const questionTextFor = (containerEl, diag) => {
      let question = '';
      let node = containerEl && containerEl.previousElementSibling;
      let hops = 0;
      while (node && hops < 3 && !question) { question = clean(node.textContent).slice(0, 80); node = node.previousElementSibling; hops++; }
      if (question) return question;
      // Table-row fallback: a Choices-panel question is often laid out as its OWN preceding CELL in the same
      // row, not a plain sibling of the radiogroup/fieldset element (which can be nested a level deeper
      // inside its own cell) — the sibling-walk above only ever finds something sharing the group element's
      // own direct parent. DIAGNOSTIC 2026-10-02: unverified live yet — if this ALSO comes back empty, `diag`
      // (when passed) captures the row's own outerHTML so the real structure can be read off a live run
      // instead of guessed again blind.
      const row = containerEl && containerEl.closest && containerEl.closest('tr, [role="row"]');
      if (row) {
        const cells = Array.from(row.querySelectorAll('td, th, [role="cell"], [role="gridcell"]'));
        const ownCellIdx = cells.findIndex((c) => c.contains(containerEl));
        for (let i = ownCellIdx - 1; i >= 0 && !question; i--) { question = clean(cells[i].textContent).slice(0, 80); }
      }
      if (!question && diag) diag.push((row || containerEl) ? (row || containerEl).outerHTML.slice(0, 1200) : '(no row/container element to dump)');
      return question;
    };
    // Group by the nearest ancestor that plausibly scopes ONE question's options — role=radiogroup for ARIA
    // widgets. For a native <input type="radio">, the real, authoritative grouping signal is its OWN shared
    // `name` attribute (that's what makes a browser treat a set of radios as mutually exclusive at all) — NOT
    // DOM ancestry. CONFIRMED live 2026-10-06 (DIG36): a 6-option group ("Select Language to display in
    // Paragraph") renders each option in its OWN separate wrapper <div> with no shared <fieldset>, so grouping
    // by `el.closest('fieldset') || el.parentElement` split it into six different "groups of 1" instead of one
    // real group of 6 — each got clicked independently rather than treated as one mutually-exclusive choice.
    // Falls back to fieldset/parent only when there's genuinely no name attribute to group by.
    const groupKeyEl = (el) => {
      if (el.getAttribute('role') === 'radio') return el.closest('[role="radiogroup"]') || el.parentElement;
      const name = el.getAttribute('name');
      return name ? `radio-name:${name}` : (el.closest('fieldset') || el.parentElement);
    };
    const radios = Array.from(document.querySelectorAll('[role="radio"], input[type="radio"]'));
    const groups = [];
    const seen = new Map();
    radios.forEach((el, idx) => {
      if (el.offsetParent === null) return; // invisible — skip from grouping, but idx still ties to the full list below
      const key = groupKeyEl(el);
      let g = seen.get(key);
      if (!g) { g = { key, items: [], nameAttr: el.getAttribute('name') || '' }; seen.set(key, g); groups.push(g); }
      g.items.push({ idx, label: labelFor(el), checked: el.getAttribute('aria-checked') === 'true' || el.checked === true });
    });
    const results = [];
    const skipped = [];
    const diag = [];
    for (const g of groups) {
      const labels = g.items.map((it) => it.label);
      const alreadyChecked = g.items.find((it) => it.checked);
      if (g.items.length === 2 && labels.includes('yes') && labels.includes('no')) {
        const yesItem = g.items.find((it) => it.label === 'yes');
        if (yesItem.checked) { skipped.push('already Yes'); continue; }
        results.push({ idx: yesItem.idx, chosenLabel: 'Yes', question: nameAttrQuestion(g.nameAttr) || questionTextFor(g.key, diag) || '(unlabeled choice)' });
        continue;
      }
      // CONFIRMED by user 2026-10-06 (DIG36): a radio group that ISN'T a binary yes/no pair (e.g. DIG36's own
      // 6-way "for bodily injury/property damage per claim" / "...per occurrence" / two garagekeepers variants
      // / etc.) used to be skipped here entirely — generalized to every template, not special-cased to this
      // one: any group with NOTHING already selected gets its FIRST option picked, same reasoning as always
      // picking "Yes" for a binary choice — exercising ONE real content path beats leaving a BA-authored,
      // presumably-required selection blank (which can itself block Complete Document, and leaves every one
      // of that group's conditional paragraphs entirely unvalidated either way). A group that already HAS a
      // selection (the claim/template's own default) is left alone, same as an already-"Yes" pair above.
      if (alreadyChecked) { skipped.push(`group of ${g.items.length} already has a selection (labels: ${labels.join('/')})`); continue; }
      if (!g.items.length) continue;
      const firstItem = g.items[0];
      results.push({ idx: firstItem.idx, chosenLabel: firstItem.label || '(option 1)', question: nameAttrQuestion(g.nameAttr) || questionTextFor(g.key, diag) || '(unlabeled choice)' });
    }
    // Standalone checkboxes — a DIFFERENT question shape from the yes/no radio pairs above (not part of any
    // group at all): just check it if it isn't already checked. Indexed into its OWN separate list
    // (checkboxes), not the radios list above.
    // CONFIRMED live 2026-10-02 (DIG11): the editor's own "Show Choices Inline" view-preference toggle (a
    // switch next to the "All/To Do" tabs atop the Choices panel — editor chrome, not a template business
    // question) matches this same generic selector and got checked by mistake. Excluded by label; a narrow,
    // targeted exclusion for the one false positive actually seen, not a broad heuristic guess.
    const EDITOR_CHROME_RE = /show choices inline/i;
    const checkboxes = Array.from(document.querySelectorAll('[role="checkbox"], input[type="checkbox"]'));
    const checkboxResults = [];
    checkboxes.forEach((el, idx) => {
      if (el.offsetParent === null) return;
      const lbl = labelFor(el);
      if (EDITOR_CHROME_RE.test(lbl)) { skipped.push(`editor chrome, not a business choice (label: ${lbl})`); return; }
      const checked = el.getAttribute('aria-checked') === 'true' || el.checked === true;
      if (checked) { skipped.push(`checkbox already checked (label: ${lbl})`); return; }
      const container = el.closest('[role="row"], tr, td, div') || el.parentElement;
      const nameQuestion = nameAttrQuestion(el.getAttribute('name') || el.id);
      checkboxResults.push({ idx, question: nameQuestion || lbl || questionTextFor(container, diag) || '(unlabeled checkbox)' });
    });
    return { results, checkboxResults, totalRadios: radios.length, totalGroups: groups.length, totalCheckboxes: checkboxes.length, skipped, diag };
  }).catch((e) => ({ results: [], checkboxResults: [], totalRadios: 0, totalGroups: 0, totalCheckboxes: 0, skipped: [], diag: [], scanError: e.message }));
}

async function selectAllYesNoChoices(root, { log = console.log, label = 'main page' } = {}) {
  let found = await scanChoicesOnce(root);
  if (found.scanError) log(`selectAllYesNoChoices (${label}): scan failed — ${found.scanError}`);
  // CONFIRMED live 2026-10-02 (DIG181-PR-DE/PR-VA): radios can show up in the raw DOM count but form ZERO
  // usable yes/no groups (not just fewer than expected — none at all), the exact same "editor loaded but
  // content hasn't actually mounted into the DOM yet" render race already proven and fixed for merge fields
  // ("0 merge fields found" — see validationService.js's own comment on that fix) rather than evidence this
  // scenario's document genuinely has no Choices panel (THAT case shows 0 radios total, not >0 radios forming
  // 0 groups). One retry after the same 2s wait used for the merge-field fix, keeping whichever scan found
  // more rather than blindly trusting the retry.
  if (found.totalRadios > 0 && found.totalGroups === 0 && found.results.length === 0) {
    await root.waitForTimeout(2000);
    const retryFound = await scanChoicesOnce(root);
    if (retryFound.totalGroups > found.totalGroups || retryFound.checkboxResults.length > found.checkboxResults.length) {
      log(`selectAllYesNoChoices (${label}): retry after a 2s render-wait found ${retryFound.totalGroups} group(s) (was 0) — using the retry scan instead.`);
      found = retryFound;
    } else {
      log(`selectAllYesNoChoices (${label}): retry after a 2s render-wait still found 0 usable group(s) — this scenario's Choices panel genuinely isn't forming valid yes/no pairs, not just a render-timing fluke.`);
    }
  }

  log(`selectAllYesNoChoices (${label}): ${found.totalRadios} radio(s) in ${found.totalGroups} group(s), ${found.totalCheckboxes} checkbox(es) total; ${found.results.length} choice(s) and ${found.checkboxResults.length} standalone checkbox(es) to set` + (found.skipped.length ? `; skipped: ${found.skipped.slice(0, 5).join(' | ')}` : ''));
  if (found.diag && found.diag.length) {
    found.diag.forEach((html, i) => log(`selectAllYesNoChoices (${label}): DIAG — no real question label found for choice #${i + 1}, nearby HTML: ${html}`));
  }
  const applied = [];
  if (!found.results.length && !found.checkboxResults.length) return applied;
  const { results, checkboxResults } = found;
  const radiosLocator = root.locator('[role="radio"], input[type="radio"]');
  for (const item of results) {
    try {
      const radio = radiosLocator.nth(item.idx);
      // CONFIRMED live 2026-10-02 (DIG181-PR-DE): a single click here, same widget family as the additional-
      // recipient "Remove" checkbox, can genuinely fail to register — visually confirmed by the user (the
      // radio still showed "No" after this code logged a "successful" click, with no exception thrown and no
      // DOM state ever flipping). Same 4-attempt click+focus/Space retry already proven reliable for
      // checkboxes below, not a one-shot click+poll.
      let confirmed = false;
      for (let attempt = 1; attempt <= 4 && !confirmed; attempt++) {
        if (attempt > 1) await root.waitForTimeout(300);
        await radio.click({ force: true, timeout: 3000 }).catch(() => {});
        confirmed = await radio.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked === true).catch(() => false);
        if (!confirmed) {
          await radio.focus().catch(() => {});
          await radio.press('Space').catch(() => {});
          confirmed = await radio.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked === true).catch(() => false);
        }
      }
      if (confirmed) {
        log(`selectAllYesNoChoices (${label}): selected "${item.chosenLabel}" for "${item.question}"`);
        applied.push(`${item.question}: ${item.chosenLabel}`);
      } else {
        // Genuinely never took, even after retries — this is OUR automation failing to click, not evidence
        // the choice stayed unselected by the user's/claim's own doing. Don't push it into `applied`: per user
        // direction 2026-10-02, a choice that was never actually confirmed selected shouldn't have its gated
        // content validated (or even shown in the report) — conflating "we couldn't click it" with "it
        // printed and shouldn't have" would be a misleading FAIL, not a real document defect.
        log(`selectAllYesNoChoices (${label}): WARNING — could not get "${item.question}" to register as "${item.chosenLabel}" after 4 attempts; leaving it out so its gated content isn't wrongly expected to print.`);
      }
    } catch (e) {
      log(`selectAllYesNoChoices (${label}): could not click "Yes" for "${item.question}" — ${e.message}`);
    }
  }
  // CONFIRMED live 2026-10-02 (the additional-recipient "Remove" checkbox, same widget family): a single
  // click, and even a single focus+Space keypress, each independently failed to toggle this kind of custom
  // checkbox on at least one live run — genuine flakiness, not a one-off. Retry the whole click-then-Space
  // sequence a few times with a short settle pause rather than trying each strategy only once.
  const checkboxesLocator = root.locator('[role="checkbox"], input[type="checkbox"]');
  for (const item of checkboxResults) {
    try {
      const checkbox = checkboxesLocator.nth(item.idx);
      let confirmed = false;
      for (let attempt = 1; attempt <= 4 && !confirmed; attempt++) {
        if (attempt > 1) await root.waitForTimeout(300);
        await checkbox.click({ force: true, timeout: 3000 }).catch(() => {});
        confirmed = await checkbox.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked === true).catch(() => false);
        if (!confirmed) {
          await checkbox.focus().catch(() => {});
          await checkbox.press('Space').catch(() => {});
          confirmed = await checkbox.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked === true).catch(() => false);
        }
      }
      log(`selectAllYesNoChoices (${label}): checked "${item.question}"${confirmed ? '' : ' — WARNING: never showed as checked after retries; the document may not actually reflect this choice'}`);
      applied.push(`${item.question}: Yes`);
    } catch (e) {
      log(`selectAllYesNoChoices (${label}): could not check "${item.question}" — ${e.message}`);
    }
  }
  // Give the document a moment to regenerate/reflow around the new choice before the caller reads merge
  // fields or proceeds to Save/Complete — CONFIRMED live this isn't instantaneous (see the race noted above).
  await root.waitForTimeout(1000);
  return applied;
}

// ── 3. Enumerate merge fields inside that iframe ─────────────────────────────────────────────────────
// CONFIRMED live: `span.th-data-value-editable` = editable, `span.th-data-value` (without that modifier)
// = locked — see file header. Each field's locator is a POSITIONAL `.nth(idx)` against this same live
// selector, not a custom attribute tagged onto the element — CONFIRMED live 2026-09-29 (DIG166) that a
// custom attribute doesn't survive: committing an edit doesn't just replace the JUST-edited span (already
// documented below), it can also make Thunderhead regenerate OTHER nearby spans in the same reflowing
// paragraph, and a freshly-generated span never carries an attribute we injected onto the old one — a
// locator built on it then finds nothing and the eventual click times out. `.nth(idx)` instead re-runs the
// CSS selector live at click time, so it keeps finding whatever CURRENTLY sits in that position even after
// Thunderhead swaps the element out, as long as the field COUNT and ORDER stay stable (true here — edits
// change a field's displayed value, never how many merge fields exist or where).
async function readMergeFields(frame) {
  const SELECTOR = 'span.th-data-value, span.th-data-value-editable';
  const raw = await frame.evaluate((selector) => {
    // CONFIRMED live 2026-09-30 (DIG52's table-cell labels): the editor's own DOM carries a literal pilcrow
    // (¶) as a paragraph-end marker inside table cells (e.g. "Our Claim No.:¶") — not whitespace as far as
    // \s is concerned, so it survived into the report as visible junk ("Our Claim No.:¶"). Non-breaking
    // spaces ( ) show up in the same editor content and get the same treatment.
    const clean = (t) => (t || '').replace(/[¶ ]/g, ' ').replace(/\s+/g, ' ').trim();
    const spans = Array.from(document.querySelectorAll(selector));
    // The on-page label immediately before a field (e.g. "Insured Name:", "RE: Claim Number") is what the
    // Data Dictionary's "ClaimCenter Field Display" column (I) is written to match — walks the field's
    // containing block (paragraph/div/table cell) collecting text UP TO the field itself, so it can't
    // accidentally include a label that actually belongs to some other field later in the same block.
    function precedingLabelText(span, maxLen) {
      const block = span.closest('p, div, li, td, th') || span.parentElement;
      if (!block) return '';
      let text = '';
      let stop = false;
      (function walk(node) {
        if (stop) return;
        if (node === span) { stop = true; return; }
        if (node.nodeType === 3) { text += node.textContent; return; }
        for (const child of node.childNodes) { walk(child); if (stop) return; }
      })(block);
      const own = clean(text);
      if (own) return own.slice(-maxLen);
      // CONFIRMED live 2026-09-30 (DIG52's Claim No./Insured/Date of Loss/Claimant rows): a template often
      // lays a label and its field out as ADJACENT table cells ("Our Claim No.:" | the field), not sharing
      // one block, so the field's own cell has no preceding text at all and the walk above comes back empty
      // even though a perfectly good label sits right next to it. Fall back to the nearest earlier sibling
      // cell's own text (skipping any empty spacer cells) before giving up.
      const cell = span.closest('td, th');
      if (cell) {
        let sib = cell.previousElementSibling;
        while (sib) {
          const sibText = clean(sib.textContent || '');
          if (sibText) return sibText.slice(-maxLen);
          sib = sib.previousElementSibling;
        }
      }
      return '';
    }
    // CONFIRMED live 2026-10-06 (DIG36, via a full DOM dump of its "Select Language to display in Paragraph"
    // choice): SmartCOMM renders EVERY option's own paragraph as a live, visible preview simultaneously — all
    // 6 variants' merge fields (including duplicate copies of locked fields like "Claimant Name" and the
    // editable deductible-amount field) sit in the DOM at once, inside their own `.th-choice` wrapper, with
    // ONLY that wrapper's own radio (`.th-choice-input-checked` vs `-unchecked`) distinguishing which one will
    // actually print. Only ONE copy (the selected option's) is real content; the other 5 will never appear in
    // the generated document at all. Without this, every one of those fields gets edited/validated up to 6x
    // over — wasted edit attempts on content that can't survive into the PDF, and the SAME underlying
    // dictionary disagreement (e.g. "Claimant Name" or "Underwriting Company" locked-when-it-should-be-
    // editable) reported as 6 near-duplicate failures instead of 1 (per user direction 2026-10-06).
    function inUnselectedChoice(span) {
      const wrapper = span.closest('.th-choice');
      if (!wrapper) return false; // not part of any choice-option preview at all — unaffected
      const radio = wrapper.querySelector('input[type="radio"], [role="radio"]');
      if (!radio) return false; // no radio found — don't guess, leave it alone
      const checked = radio.classList.contains('th-choice-input-checked') || radio.getAttribute('aria-checked') === 'true' || radio.checked === true;
      return !checked;
    }
    return spans.map((s, i) => ({
      idx: i, text: clean(s.textContent), editable: s.classList.contains('th-data-value-editable'),
      labelContext: precedingLabelText(s, 80), inUnselectedChoice: inUnselectedChoice(s),
    }));
  }, SELECTOR);
  const base = frame.locator(SELECTOR);
  // One field the editor wraps onto two lines comes back as two spans — "[6007 CHARLESTOWN RD," + "MERCERSBURG, PA
  // 17236-8704]" (DIG28/DIG30 Loss Location), "[PNPR2-7116 Incorrect CA Liab Prem I" + "RKB]" (DIG28 Insured Name).
  // Read as two fields, the second piece was "edited" on its own ("value never appeared" FAIL) and the first piece
  // alone was compared with the payload (CONFIRMED 2026-10-23: 9 of 72 failures in the last week's runs). A span that
  // opens "[" without closing joins the following spans up to the one that closes "]"; the joined field keeps the
  // FIRST piece's position (that's where a double-click opens the editor) and its pieces' idx in `pieces`.
  const merged = [];
  for (let i = 0; i < raw.length; i++) {
    const f = { ...raw[i] };
    const opens = (t) => /^\[/.test(t) && !/\]$/.test(t);
    if (opens(f.text)) {
      const pieces = [f.idx];
      let j = i + 1;
      while (j < raw.length && raw[j].editable === f.editable && !/^\[/.test(raw[j].text) && pieces.length < 6) {
        f.text = `${f.text} ${raw[j].text}`.replace(/\s+/g, ' ');
        pieces.push(raw[j].idx);
        if (/\]$/.test(raw[j].text)) break;
        j++;
      }
      if (/\]$/.test(f.text) && pieces.length > 1) { f.pieces = pieces; i = j; }
      else f.text = raw[i].text; // never closed — leave the spans as they were
    }
    merged.push(f);
  }
  return merged.map((f) => ({
    ...f,
    stripped: f.text.replace(/^\[+/, '').replace(/\]+$/, '').trim(),
    locator: base.nth(f.idx),
  }));
}

// ── 4. Double-click a field to open its inline editor; read its real technical name; optionally edit ──
// Always resolves (never throws) — every outcome (including "not a recognized editor UI") is reported in
// the return value, since a BLOCKED classification for one odd field shouldn't abort the whole scenario.
async function inspectAndMaybeEdit(frame, page, field, { newValue, fallbackValue, typedValue, log = console.log } = {}) {
  const before = field.text;
  try {
    // CONFIRMED live 2026-09-29 (DIG166, a 26-field template — DIG15/DIG7's much shorter templates never hit
    // this): scrollIntoViewIfNeeded can burn its FULL default ~15s timeout and still fail, specifically on
    // fields that render with a hover-name tooltip badge (e.g. "editableField1") visible right over the
    // target in a diagnostic screenshot taken mid-hang — consistent with that tooltip repositioning on every
    // frame and never letting Playwright's stability check see two consecutive settled frames. Scrolling
    // accurately isn't actually required for a headless-style automation click (only for a real user's
    // mouse), so this no longer waits on it: a short best-effort scroll, swallowed if it fails, followed by
    // a FORCED double-click that skips Playwright's own visibility/stability/receives-events actionability
    // checks entirely (the exact checks that were the ones hanging). A field this lands on incorrectly (e.g.
    // truly hidden, 0-size) still fails safely below via "no popup appeared" — force only skips the
    // pre-click waiting, not the verification of what actually happened after.
    // Marks every input/select/textarea already visible BEFORE this click, so the fallback lookup below (for
    // a field type that edits via a bare inline <input> rather than a `.th-dataItemInlineEditor` popup — see
    // its own comment) can tell a genuinely NEW element apart from some other, unrelated, always-present
    // control elsewhere on the page. CONFIRMED live 2026-09-29 (DIG52): without this, an unscoped "any
    // visible input" fallback matched an always-present "Show Choices" control (a real Thunderhead UI
    // element, unrelated to any specific field) on EVERY locked field's double-click, so all 12 of that
    // template's locked fields wrongly reported as "changed" (FAIL) instead of correctly resisting the edit
    // (PASS) — a regression from the fallback added for DIG166's date fields.
    await frame.evaluate(() => {
      document.querySelectorAll('input, select, textarea').forEach((el) => {
        if (el.offsetParent !== null) el.setAttribute('data-th-preexisting-input', '1');
      });
    }).catch(() => {});
    await field.locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await field.locator.dblclick({ timeout: 5000, force: true });
  } catch (e) {
    return { attempted: false, changed: null, technicalName: null, before, after: before, note: `Could not double-click: ${e.message.split('\n')[0]}` };
  }
  // Finding the inline editor is POLLED and the double-click RE-ISSUED, not checked once: CONFIRMED live
  // 2026-10-13 (DIG108) the `.th-dataItemInlineEditor` opens with its string textbox still `display:none`
  // (class "hide") for a short moment after the double-click, and the old `.first()` match grabbed that hidden
  // input (or the single ~300ms check saw nothing visible) and gave up with "no recognized editor UI" — yet a
  // later re-double-click (the outer retry pass) edited the very same field fine. ~6 of 14 editable fields hit
  // this per DIG108 scenario; whenever the outer passes didn't happen to recover a REQUIRED one, Complete
  // Document failed with "Content is not allowed in prolog" and reverted the whole draft. Polling for a
  // VISIBLE editor control — and re-issuing the double-click if none shows — makes the first pass reliable.
  const findEditor = async () => {
    for (const sel of [
      // `:visible` so the momentarily-hidden string sub-editor is skipped until it actually un-hides (or this
      // field's real, different sub-editor is picked instead) — the old `.first()` grabbed the hidden one.
      '.th-dataItemInlineEditor input:visible, .th-dataItemInlineEditor select:visible, .th-dataItemInlineEditor textarea:visible',
      // A field type that edits via a bare inline <input> in the document flow with NO `.th-dataItemInlineEditor`
      // wrapper (CONFIRMED live 2026-09-29, DIG166's "20__" year field). NEWLY-appeared controls only — excludes
      // always-present ones (e.g. DIG52's "Show Choices") tagged just before the click above.
      'input:visible:not([data-th-preexisting-input]), select:visible:not([data-th-preexisting-input]), textarea:visible:not([data-th-preexisting-input])',
    ]) {
      const cand = frame.locator(sel).first();
      if (await cand.isVisible().catch(() => false)) return cand;
    }
    return null;
  };
  // Editable fields: up to 3 double-click attempts, each polling ~3s for the editor to show. A locked field is
  // SUPPOSED to open nothing, so it gets one short check — keeps it fast and still correctly "resisted".
  let popupInput = null;
  const openAttempts = field.editable ? 3 : 1;
  const pollMs = field.editable ? 3000 : 400;
  for (let attempt = 1; attempt <= openAttempts && !popupInput; attempt++) {
    if (attempt > 1) {
      await field.locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await field.locator.dblclick({ timeout: 5000, force: true }).catch(() => {});
    }
    const deadline = Date.now() + pollMs;
    do {
      popupInput = await findEditor();
      if (!popupInput) await page.waitForTimeout(200);
    } while (!popupInput && Date.now() < deadline);
  }
  let popupVisible = !!popupInput;
  if (!popupVisible) {
    // DIAGNOSTIC (gated by DEBUG_STUCK_FIELD_HTML): for an EDITABLE field whose double-click produced no
    // recognized text editor, capture what it DID open + the field's own static markup, so the non-text widget
    // type can be identified and handled generically. Off by default.
    if (field.editable && process.env.DEBUG_STUCK_FIELD_HTML) {
      const fieldHtml = await field.locator.evaluate((el) => {
        const container = el.closest('p, div, li, td, th') || el.parentElement || el;
        return { spanClass: el.className, spanAttrs: Array.from(el.attributes).map((a) => `${a.name}=${a.value}`).join(' '), container: (container.outerHTML || '').replace(/\s+/g, ' ').slice(0, 700) };
      }).catch((e) => ({ err: e.message }));
      const opened = await frame.evaluate(() => {
        const vis = (el) => el && el.offsetParent !== null;
        const brief = (el) => ({ tag: el.tagName, type: el.getAttribute('type'), role: el.getAttribute('role'), aria: el.getAttribute('aria-label'), cls: el.className });
        return {
          newControls: Array.from(document.querySelectorAll('input:not([data-th-preexisting-input]), select, textarea, [contenteditable="true"]')).filter(vis).map(brief),
          inlineEditors: Array.from(document.querySelectorAll('.th-dataItemInlineEditor, [class*="InlineEditor"]')).filter(vis).map((el) => (el.outerHTML || '').replace(/\s+/g, ' ').slice(0, 500)),
          widgets: Array.from(document.querySelectorAll('[class*="calendar" i], [class*="datepicker" i], [class*="DatePicker"], [role="dialog"], [role="listbox"], [role="menu"], [class*="dropdown" i]')).filter(vis).map(brief),
        };
      }).catch((e) => ({ err: e.message }));
      log(`[DIAG stuck-field] "${String(before).slice(0, 70)}" | field=${JSON.stringify(fieldHtml)} | opened=${JSON.stringify(opened).slice(0, 1600)}`);
    }
    // Locked fields land here too (CONFIRMED live: dblclick dispatches fine, no popup ever appears).
    return { attempted: false, changed: false, technicalName: null, before, after: before, note: field.editable ? 'Double-click did not open a recognized editor UI (may be a non-text field type not yet supported).' : 'No edit popup appeared (expected for a locked field).' };
  }

  const ariaLabel = await popupInput.getAttribute('aria-label').catch(() => null);
  const technicalName = ariaLabel ? ariaLabel.replace(/\s+\S+$/, '') : null; // "insuredName string" -> "insuredName"
  const inputTag = await popupInput.evaluate((el) => el.tagName).catch(() => null);
  if (field.editable && process.env.DEBUG_STUCK_FIELD_HTML) {
    const det = await popupInput.evaluate((el) => ({ tag: el.tagName, type: el.getAttribute('type'), pattern: el.getAttribute('pattern'), placeholder: el.getAttribute('placeholder'), maxlength: el.getAttribute('maxlength'), aria: el.getAttribute('aria-label'), cls: el.className, optionCount: el.tagName === 'SELECT' ? el.options.length : undefined, options: el.tagName === 'SELECT' ? Array.from(el.options).slice(0, 12).map((o) => o.text) : undefined })).catch((e) => ({ err: e.message }));
    log(`[DIAG input-editor] "${String(before).slice(0, 70)}" | input=${JSON.stringify(det)}`);
  }

  // Checkbox fields ("checkBox1", shown as "[ ]") take an "X", not a text marker — per user direction 2026-10-17;
  // the earlier bulk runs show "[QA-EDIT-n]" typed into them never stuck (still "[ ]" afterwards).
  const CHECKBOX_NAME = /^(c(heck)?b(ox)?|chk|check|opt(ion)?)\d*$|check\s*box|^chk|(cb|chk|box)\d*$/i;
  const GENERIC_NAME = /^(editable|field|text|value|input)\w*?\d*$/i;
  if (newValue !== undefined && /^check\s*box/i.test(technicalName || '')) newValue = 'X';
  // The field's real name is only known now (editor open), so the Data Dictionary row - and its data type (column D:
  // Date / Money / Number / Time) - is looked up again with it; a typed row decides what is typed (user direction 2026-11-10).
  const typed = newValue !== undefined && typedValue && technicalName && !CHECKBOX_NAME.test(technicalName) ? typedValue(technicalName) : null;
  if (typed) {
    if (typed.value !== newValue) {
      log(`[Interactive] "${technicalName}" is ${typed.dataType} in the Data Dictionary (${typed.attributeName}) - typing "${typed.value}" instead of "${newValue}".`);
      newValue = typed.value;
    }
  }
  // The reverse: an EMPTY text field also shows as "[ ]", so it was given an "X" too — DIG15S claimantDOB /
  // claimantAddress, DIG1043 insuredName (2026-10-30: "no span with the new value", FAIL). A real name that isn't a
  // checkbox gets a normal text marker (a date for a date-named field).
  // Only names that clearly hold data — checkboxes come as "cb1", "checkBox2", "opt3"… (DIG128MI).
  // Checkbox-like names: "cb1", "checkBox2", "chk3", "opt4", "injuredCB" — not "amountOfCheck" (DIG21 2026-10-30 got
  // "$X" for its check amount because any "check" in the name counted).
  // Any other real data name ("deductible", DIG60: "has a [ ] deductible" got "X") is a text field too.
  else if (newValue === 'X' && technicalName && !CHECKBOX_NAME.test(technicalName) && !GENERIC_NAME.test(technicalName)
    && /[a-z]{4,}/i.test(technicalName)) { // a real word — "b3", "o12" are checkbox ids (DIG151 2026-11-02)
    // A money field takes digits only (same as buildEditValue's "$" rule), so the PDF still shows a currency value.
    newValue = /dob|date|birth/i.test(technicalName) ? '01/15/1990'
      : /amount|deductible|price|cost|total|limit/i.test(technicalName) ? String(900 + (Number(String(fallbackValue || '').match(/\d+$/)?.[0]) || 0))
        : (fallbackValue || 'QA-EDIT');
  }
  // Generic names ("editableField7", DIG202 2026-10-30) say nothing, so the layout decides: a checkbox starts its
  // line/cell, while an empty TEXT field follows its label — "$[ ]", "on [ ]", "Other: [ ]", or a cell after "Account Number:".
  else if (newValue === 'X' && !CHECKBOX_NAME.test(technicalName || '')) {
    const textField = await field.locator.evaluate((el) => {
      // Each block ends with a hidden "¶" control mark (th-control-code-off) — not text.
      const clean = (t) => (t || '').replace(/¶/g, '').replace(/\s+/g, ' ').trim();
      const block = el.closest('td, th, p, li') || el.parentElement;
      if (!block) return false;
      const r = el.ownerDocument.createRange();
      r.setStart(block, 0); r.setEndBefore(el);
      const before = clean(r.toString()).replace(/\[\s*\]/g, '').trim();
      // Only a label end ("Other:", "$") or a preposition ("on", "dated") — "(including [ ] admission" and
      // "reports, [ ] x-ray" are checkboxes mid-line (DIG202).
      // A "$" label means a money field (DIG151 Gross Loss "$ [ ]" — QA 2026-11-03: dollar fields take numbers).
      if (/\$$/.test(before)) return 'money';
      if (before) return /[:$#]$|\b(on|of|for|to|by|at|dated|from|is|was|in|until|a|an|the|your|our)$/i.test(before);
      const cell = el.closest('td, th');
      const prev = cell && cell.previousElementSibling;
      if (prev && /\$$/.test(clean(prev.textContent))) return 'money';
      if (prev && /:$/.test(clean(prev.textContent))) return true;
      // A data-entry grid (DIG202 mileage table: Date / Facility / Reason / Mileage): every cell in the row is an
      // empty field, nothing else — a checkbox row always has its label text in a cell next to it (DIG51).
      const row = cell && cell.closest('tr');
      if (!row || row.cells.length < 2) return false;
      // Field values don't count — a cell already given its marker earlier in this pass still has no label text.
      const labelText = (c) => { const k = c.cloneNode(true); k.querySelectorAll('span.th-data-value-editable').forEach((s) => s.remove()); return clean(k.textContent); };
      return Array.from(row.cells).every((c) => !labelText(c) && c.querySelector('span.th-data-value-editable'));
    }).catch(() => false);
    if (textField === 'money') newValue = String(900 + (Number(String(fallbackValue || '').match(/\d+$/)?.[0]) || 0));
    else if (textField) newValue = fallbackValue || 'QA-EDIT';
  }

  if (newValue === undefined) {
    // Identify only — cancel without committing (CONFIRMED live safe: Escape leaves the field unchanged).
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(200);
    if (await popupInput.isVisible().catch(() => false)) await frame.locator('body').click({ position: { x: 2, y: 2 } }).catch(() => {});
    return { attempted: false, changed: null, technicalName, before, after: before, note: '' };
  }

  if (inputTag !== 'INPUT' && inputTag !== 'TEXTAREA') {
    await page.keyboard.press('Escape').catch(() => {});
    return { attempted: false, changed: null, technicalName, before, after: before, note: `Inline editor is a <${inputTag}>, not a plain-text <input>/<textarea> this supports yet — left untouched.` };
  }

  // A copied value + "-edited" can be longer than the input allows; fill() would cut it short and the shortened text
  // would never be found as this field's edit — use the short fallback marker (QA-EDIT-n) for that field instead.
  const maxLength = Number(await popupInput.getAttribute('maxlength').catch(() => null)) || 0;
  if (fallbackValue && /-edited[.,;:!?]*$/.test(newValue) && maxLength > 0 && newValue.length > maxLength) newValue = fallbackValue;
  // Every editable span's text before typing (editor open) — to tell a twin rendering of this field's data from another field.
  const spansBefore = await field.locator.evaluate((own) => Array.from(own.ownerDocument.querySelectorAll('span.th-data-value-editable')).map((x) => (x.textContent || '').replace(/\s+/g, ' ').trim())).catch(() => []);
  await popupInput.fill(newValue).catch((e) => log(`[Interactive] Could not fill the inline editor for "${field.stripped}": ${e.message}`));
  // CONFIRMED live 2026-09-30 (65-template sweep, DIG239): a <textarea>-based field is otherwise identical
  // to the <input> one, but Enter there inserts a newline instead of committing — every unedited required
  // field breaks Complete Document entirely (see the retry-pass comment in validationService.js), so this
  // isn't just a cosmetic miss. Blurring (clicking elsewhere in the frame) commits it instead, same as how a
  // real user tabbing/clicking away from a textarea would.
  if (inputTag === 'TEXTAREA') {
    await frame.locator('body').click({ position: { x: 2, y: 2 } }).catch(() => {});
  } else {
    await page.keyboard.press('Enter').catch(() => {});
  }
  await page.waitForTimeout(400);

  const plain = newValue.replace(/[[\]]/g, '');
  // The value must land in THIS field: CONFIRMED 2026-10-17 (DIG242 trace) the "907" typed for Policy No. showed up
  // in "Our Insured" one row up, and the old page-wide search still called it a successful Policy Number edit (the
  // PDF then had the original policy number, reported as "edit didn't survive"). A hit in the same paragraph/cell
  // still counts (a placeholder wrapped into several spans, DIG108); anywhere else is `landedElsewhere`, reported
  // as not edited so the retry pass tries this field again. "X" (checkbox) only ever counts in its own span.
  const placement = await field.locator.evaluate((own, needle) => {
    const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
    // "QA-EDIT-1" must not match a span showing "QA-EDIT-10".
    // Ignores case and spaces: DIG27's Loss Location (2026-10-28) shows the typed "…44446-4145-edited" wrapped as
    // "…44446- 4145-edited", so the exact-text search called a successful edit "never appeared".
    const squash = (t) => (t || '').replace(/\s+/g, '').toLowerCase();
    const has = (t) => (/^QA-EDIT-\d+$/.test(needle) ? new RegExp(`${needle}(?!\\d)`, 'i').test(t || '') : squash(t).includes(squash(needle)));
    if (has(own.textContent)) return { after: clean(own.textContent) };
    const hit = needle === 'X' ? null : Array.from(own.ownerDocument.querySelectorAll('span.th-data-value-editable')).find((s) => has(s.textContent));
    // Not in any editable span, but on the page: the field re-rendered its committed value as plain text (DIG27 Loss
    // Location, 2026-10-28 — the completed PDF has the edit). No other field took it, so it's this field's; the PDF
    // check (verifyInteractiveEditsInPdf) still confirms it survived.
    if (!hit) return needle !== 'X' && squash(own.ownerDocument.body.innerText).includes(squash(needle)) ? { after: needle } : { after: null };
    const block = (el) => el.closest('p, li, td, th') || el.parentElement;
    return block(hit) === block(own) ? { after: clean(hit.textContent) } : { after: null, landedElsewhere: clean(hit.textContent) };
  }, plain).catch(() => ({ after: null }));
  // The same data item drawn twice (DIG210 2026-10-29: three spans bound to ClaimantAddressLine1, all showing
  // "[800-877-0600 x4316]"): the edit shows in a twin span that held exactly this field's value before — that's
  // this field's edit, not a different field's. A span that held something else (DIG242's "Our Insured") still isn't.
  if (placement.landedElsewhere && spansBefore.length) {
    const twin = await field.locator.evaluate((own, [needle, before, was]) => {
      const sq = (t) => (t || '').replace(/\s+/g, '').toLowerCase();
      const spans = Array.from(own.ownerDocument.querySelectorAll('span.th-data-value-editable'));
      // By value, not index: the snapshot is taken with the editor open, so this field's own span may be missing from it.
      const hit = spans.find((x) => x !== own && sq(x.textContent).includes(sq(needle)));
      const plainOf = (t) => sq(t).replace(/[[\]]/g, '');
      const copied = plainOf(needle) === `${plainOf(before)}-edited`;
      return hit && copied && was.some((t) => plainOf(t) === plainOf(before)) && !sq(own.textContent).includes(sq(needle)) ? (hit.textContent || '').replace(/\s+/g, ' ').trim() : null;
    }, [plain, String(before), spansBefore]).catch(() => null);
    if (twin) { log(`[Interactive] "${plain}" shows in a twin span of the same data (it held "${before}" too) — counted as this field's edit.`); placement.after = twin; delete placement.landedElsewhere; }
  }
  const after = placement.after;
  if (placement.landedElsewhere) log(`[Interactive] "${plain}" typed for "${field.labelContext || field.stripped}" landed in a different field ("${placement.landedElsewhere}") — not counted as this field's edit.`);
  // `after` is the LIVE EDITOR's own display text, which CONFIRMED live double-wraps an already-bracketed
  // committed value in its own bracket decoration (typing "[QA-EDIT-2]" renders here as "[[QA-EDIT-2]]") —
  // that decoration is a live-editing-only UI affordance, not part of the real stored value: the completed
  // PDF later renders the plain committed value with none of that doubling ("[QA-EDIT-2]", exactly what was
  // typed). Anything cross-checking this edit against the final PDF (see validationService.js's
  // verifyInteractiveEditsInPdf) must search for `committedMarker` (the stable, undecorated needle already
  // used to find this span), never `after` — searching for `after` false-FAILed every real, successful edit.
  //
  // CONFIRMED live 2026-10-04 (DIG53's generic "CheckBox1/2/3..."-named fields — a plain <input type="text">
  // popup, not a real checkbox; that theory was tested and disproven): when `after` comes back null, the
  // typed value isn't just misplaced into a locked span — searching the WHOLE page for it finds ZERO
  // occurrences anywhere. That's consistent with a field whose underlying data type rejects arbitrary free
  // text (the framework silently discards the edit), and whose generic aria-label (no real business name) is
  // itself a sign of a non-text widget being presented through the same plain-<input> popup as every real
  // text field. Retrying this exact field with the same fill-text strategy can never succeed — `vanished`
  // lets the caller stop re-attempting it instead of burning 3 more retry passes for nothing.
  let vanished = false;
  if (after == null && !placement.landedElsewhere) {
    const anywhereCount = await frame.evaluate((needle) => document.body.innerText.replace(/\s+/g, '').toLowerCase().split(needle.replace(/\s+/g, '').toLowerCase()).length - 1, plain).catch(() => -1);
    vanished = anywhereCount === 0;
  }
  return {
    attempted: true, changed: after != null, technicalName, before, after: after || before, committedMarker: plain, vanished,
    note: after == null
      ? placement.landedElsewhere ? `The typed value landed in a different field ("${placement.landedElsewhere}"), not this one.` : (vanished
        ? `Committed (Enter pressed) but the value never appeared anywhere on the page afterward — likely a non-text-typed field (generic "${technicalName}" name) that silently rejects free text; retrying won't help.`
        : 'Committed (Enter pressed) but no span with the new value was found afterward.')
      : '',
  };
}

// ── 4. Save / Complete / handle any confirmation popups along the way ───────────────────────────────
// CONFIRMED live 2026-09-28 this was BROKEN: "Close" is one of the THREE PERMANENT buttons on this screen
// (Close | Save Changes | Complete Document) — including it here as a generic "dismiss" word meant this
// function found and clicked that permanent button over and over (never actually stopping — the 10s
// deadline kept getting outrun because a real, "successfully" clicked button reappears every ~500ms as a
// fresh match), instead of ever finding a real transient popup. Fixed two ways: (1) drop every word broad
// enough to collide with a real primary action on this screen — keep only words that are implausible as a
// primary button name; (2) a hard attempt cap independent of elapsed time, so a similar collision in the
// future degrades to "stopped after N clicks", never a silent runaway loop.
const NEVER_AUTO_CLICK = /^(Close|Save Changes|Complete Document|Interactive|Generate|Cancel)$/i;
const MAX_DISMISS_ATTEMPTS = 3;

async function dismissAnyPopups(page, { log = console.log, maxSeconds = 10 } = {}) {
  const deadline = Date.now() + maxSeconds * 1000;
  let attempts = 0;
  let dismissedAny = false;
  while (Date.now() < deadline && attempts < MAX_DISMISS_ATTEMPTS) {
    const btn = page.getByRole('button', { name: /^(OK|Yes|Confirm|Got it|Acknowledge)$/i })
      .filter({ hasNotText: NEVER_AUTO_CLICK }).first();
    // Short timeout: with no popup there's nothing to match, and the default action timeout made this wait
    // 15s after every Save Changes / Complete Document (CONFIRMED in a 2026-10-16 trace).
    const label = await btn.innerText({ timeout: 500 }).catch(() => null);
    if (label && !NEVER_AUTO_CLICK.test(label.trim()) && await btn.isVisible({ timeout: 500 }).catch(() => false)) {
      log(`[Interactive] Dismissing a popup ("${label}")`);
      await btn.click().catch(() => {});
      attempts += 1;
      dismissedAny = true;
      await page.waitForTimeout(500);
      continue;
    }
    if (dismissedAny) break; // one clean pass with nothing left
    await page.waitForTimeout(500);
  }
  if (attempts >= MAX_DISMISS_ATTEMPTS) log(`[Interactive] Stopped dismissing popups after ${MAX_DISMISS_ATTEMPTS} clicks (safety cap) — there may still be one open.`);
}

async function saveChanges(page, { log = console.log } = {}) {
  // 2026-11-27 (43 scenarios): ClaimCenter's busy overlay (#gw-click-overlay.gw-disable-click) stayed over the page for
  // the whole 30s click. Wait up to 90s for ClaimCenter to finish before clicking.
  await page.waitForFunction(() => { const o = document.getElementById('gw-click-overlay'); return !o || !o.classList.contains('gw-disable-click'); }, null, { timeout: 90_000 })
    .catch(() => log('[Interactive] ClaimCenter still busy after 90s — trying Save Changes anyway'));
  await page.getByRole('button', { name: 'Save Changes', exact: true }).click({ timeout: 60_000 });
  await dismissAnyPopups(page, { log });
}

async function completeDocument(page, { log = console.log, scenarioId = 'scenario' } = {}) {
  // Approval-workflow documents (see clickInteractiveAndWaitForEditor) can't be completed by this user at all —
  // there's no completed PDF to fetch until an approver signs off, so say so plainly (reported BLOCKED, with the
  // editor checks already done kept) instead of a 30s timeout on a button that isn't there.
  const completeBtn = page.getByRole('button', { name: 'Complete Document', exact: true });
  if (!(await completeBtn.isVisible().catch(() => false))
    && await page.getByRole('button', { name: 'Request Approval', exact: true }).isVisible().catch(() => false)) {
    // Approve as the assignee (SMARTCOMM_APPROVAL_DISCOVERY=4, 2026-11-15): the requester can't approve its own request
    // (Approve disabled, DIG179 2026-11-10), so the assigned approver logs in (shared TEST password CC_APPROVER_PASS) in
    // a separate browser context and approves; then the requester's Documents page is recorded.
    if (process.env.SMARTCOMM_APPROVAL_DISCOVERY === '4' && process.env.CC_APPROVER_PASS) {
      const approval = require('./documentApprovalService');
      const claimNumber = ((await page.locator('body').innerText().catch(() => '')).match(/Claim:\s*([A-Z]{2}-[A-Z]{2}-\d{2}-\d{2}-\d{7})/) || [])[1];
      const req = await approval.requestApproval(page, { log, scenarioId });
      // The people on the activity row, Assigned To first ("Bill Folmar" on DIG179 — login willfolm, per user 2026-11-15).
      const names = await approval.assigneeOf(page, { description: req.description }).catch((e) => { log(`[Approval] assignee not read: ${e.message.split('\n')[0]}`); return []; });
      const { loginIdFor } = require('../e2eSteps');
      const ALIASES = { billfolm: 'willfolm' };
      const users = [...new Set(names.map((n) => { const id = loginIdFor(n); return ALIASES[id] || id; }))].filter((u) => u && u !== 'keviburk');
      log(`[Approval] claim ${claimNumber}; activity names ${names.join(' / ')} -> trying ${users.join(', ')}`);
      for (const user of claimNumber ? users : []) {
        const ctx2 = await page.context().browser().newContext();
        try {
          const p2 = await ctx2.newPage();
          const B = require('../claimCenterBase');
          await B.loginToClaimCenter(p2, { username: user, password: process.env.CC_APPROVER_PASS });
          await B.openExistingClaim(p2, claimNumber);
          await approval.approveFromWorkplan(p2, { description: req.description, log, scenarioId: `${scenarioId}_approver_${user}` });
          log(`[Approval] approved as ${user}`);
          break;
        } catch (e) { log(`[Approval] approve as ${user} failed: ${e.message.split('\n')[0]}`); } finally { await ctx2.close().catch(() => {}); }
      }
      await page.getByRole('menuitem', { name: 'Documents', exact: true }).click().catch(() => {});
      await page.waitForTimeout(5000);
      // The approved document: filter by its name, newest upload, open its properties — the normal flow then reads the
      // Identifier there (readDocumentPropertiesIdentifier) and fetches the PDF as for any completed document.
      const nameBox = page.locator('xpath=//*[normalize-space(text())="Name or Identifier"]/following::input[1]').first();
      await nameBox.fill(req.description.split(' ')[0]).catch(() => {});
      await page.getByRole('button', { name: 'Search', exact: true }).first().click().catch(() => page.getByText('Search', { exact: true }).last().click().catch(() => {}));
      await page.waitForTimeout(5000);
      const d4 = await saveDiagnostic(page, `${scenarioId}_documentsAfterApproval`).catch(() => null);
      const rowsInfo = await page.evaluate((desc) => [...document.querySelectorAll('tr')].filter((r) => r.offsetParent && r.innerText.includes(desc))
        .map((r) => r.innerText.replace(/\s+/g, ' ').trim()), req.description).catch(() => []);
      log(`[Approval] documents: ${d4 ? d4 + '.png' : ''} | rows: ${rowsInfo.join(' || ').slice(0, 1500)}`);
      const stamp = (t) => { const m = t.match(/(\d{1,2}\/\d{1,2}\/\d{4})(?:\s+(\d{1,2}:\d{2})\s*([AP]M))?/); return m ? Date.parse(`${m[1]} ${m[2] || '00:00'} ${m[3] || ''}`) || 0 : 0; };
      const newest = rowsInfo.reduce((best, t, i) => (stamp(t) >= stamp(rowsInfo[best] || '') ? i : best), 0);
      const docRows = page.locator('tr').filter({ hasText: req.description });
      if (rowsInfo.length && /\bApproved\b/.test(rowsInfo[newest])) {
        await docRows.nth(newest).locator('.gw-icon, [class*="info"], img, i').first().click().catch(() => {});
        await page.waitForTimeout(4000);
        const d5 = await saveDiagnostic(page, `${scenarioId}_approvedProperties`).catch(() => null);
        if (/Identifier/.test(await page.locator('body').innerText().catch(() => ''))) {
          log(`[Approval] approved document opened: ${rowsInfo[newest].slice(0, 160)} ${d5 ? d5 + '.png' : ''}`);
          return;
        }
        log(`[Approval] document properties did not open ${d5 ? d5 + '.png' : ''}`);
      }
    } else if (process.env.SMARTCOMM_APPROVAL_DISCOVERY === '3') {
      const approval = require('./documentApprovalService');
      const req = await approval.requestApproval(page, { assignToRe: /Bill Folmar \(System Admin Group\)/, log, scenarioId });
      await approval.approveFromWorkplan(page, { description: req.description, log, scenarioId }).catch((e) => log(`[Approval] approve failed: ${e.message.split('\n')[0]}`));
      await page.getByRole('menuitem', { name: 'Documents', exact: true }).click().catch(() => {});
      await page.waitForTimeout(5000);
      const d4 = await saveDiagnostic(page, `${scenarioId}_documentsAfterApproval`).catch(() => null);
      log(`[Approval] documents: ${d4 ? d4 + '.png' : ''} | ${((await page.locator('body').innerText().catch(() => '')) || '').replace(/\s+/g, ' ').slice(0, 1500)}`);
    } else if (process.env.SMARTCOMM_APPROVAL_DISCOVERY) {
      await page.getByRole('button', { name: 'Request Approval', exact: true }).click().catch((e) => log(`[Approval] click failed: ${e.message.split('\n')[0]}`));
      await page.waitForTimeout(6000);
      const diag = await saveDiagnostic(page, `${scenarioId}_afterRequestApproval`).catch(() => null);
      const text = ((await page.locator('body').innerText().catch(() => '')) || '').replace(/\s+/g, ' ').slice(0, 1500);
      log(`[Approval] after Request Approval: ${diag ? diag + '.png' : '(no screenshot)'} | url=${page.url()} | page text: ${text}`);
      if (process.env.SMARTCOMM_APPROVAL_DISCOVERY === '2') {
        await page.getByRole('button', { name: 'Update', exact: true }).click().catch((e) => log(`[Approval] Update click failed: ${e.message.split('\n')[0]}`));
        await page.waitForTimeout(6000);
        const d2 = await saveDiagnostic(page, `${scenarioId}_afterUpdate`).catch(() => null);
        log(`[Approval] after Update: ${d2 ? d2 + '.png' : ''} | ${((await page.locator('body').innerText().catch(() => '')) || '').replace(/\s+/g, ' ').slice(0, 900)}`);
        await page.getByRole('menuitem', { name: 'Workplan', exact: true }).click().catch(() => page.getByText('Workplan', { exact: true }).first().click().catch(() => {}));
        await page.waitForTimeout(5000);
        const d3 = await saveDiagnostic(page, `${scenarioId}_workplan`).catch(() => null);
        log(`[Approval] workplan: ${d3 ? d3 + '.png' : ''} | ${((await page.locator('body').innerText().catch(() => '')) || '').replace(/\s+/g, ' ').slice(0, 1400)}`);
      }
    }
    throw new Error('INTERACTIVE_NEEDS_APPROVAL: this document needs approval for the signed-in user ("Request Approval" instead of "Complete Document"), so no completed PDF exists to validate until an approver signs off — the editor checks (editable fields, locked text) above still ran.');
  }
  await completeBtn.click();
  await dismissAnyPopups(page, { log });

  // Case-insensitive substring, not exact — the same drift risk (wording/casing changing under a heading)
  // has bitten other exact-text matches elsewhere in this codebase (see documentService.js's own notes).
  // Races against a possible validation error banner too, so a real "can't complete this" reason surfaces
  // on its own instead of a generic timeout with no explanation.
  // The page heading specifically (role=heading, #gw-pageTitle) — NOT getByText().first(): CONFIRMED live
  // 2026-10-16 ClaimCenter's multi-tab menu keeps a hidden "Current Tab: main. Document Properties"
  // .gw-menu-header earlier in the DOM, which .first() latched onto and waited on for the full 60s while the
  // real heading was already showing — so every interactive run timed out here, before the S3 lookup.
  const propsHeading = page.getByRole('heading', { name: /Document Properties/i })
    .or(page.locator('#gw-pageTitle').filter({ hasText: /Document Properties/i })).first();
  const errorBanner = page.getByRole('group', { name: /^Errors/i }).first();
  const winner = await Promise.race([
    propsHeading.waitFor({ state: 'visible', timeout: 60000 }).then(() => 'props').catch(() => 'timeout'),
    errorBanner.waitFor({ state: 'visible', timeout: 60000 }).then(() => 'error').catch(() => 'timeout'),
  ]);
  if (winner === 'props') return;
  const diagPath = await saveDiagnostic(page, `${scenarioId}_completeDocument_${winner}`);
  if (winner === 'error') {
    const msg = (await errorBanner.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    throw new Error(`INTERACTIVE_COMPLETE_FAILED: ClaimCenter reported an error instead of completing the document — ${msg || '(error text unavailable)'}${diagPath ? ` (diagnostic: ${diagPath}.png)` : ''}`);
  }
  throw new Error(`INTERACTIVE_COMPLETE_TIMEOUT: neither "Document Properties" nor an error banner appeared within 60s of clicking Complete Document.${diagPath ? ` Diagnostic saved: ${diagPath}.png / .json` : ''}`);
}

// ── 4b. Template text a user could edit or delete ───────────────────────────────────────────────────
// The editor groups template content into fragments; a locked one carries .th-frag-locked, and anything outside
// one can be typed over or deleted. CONFIRMED live 2026-10-13: DIG122A's 44 and DIG108's 47 regular paragraphs
// all sit inside .th-frag-locked — DIG108's Pennsylvania fraud notice was the exception (an unlocked .th-frag),
// i.e. editable: the defect in Jira SMART-1313 (fraud language editable) / SMART-1339 (paragraphs deletable).
// Returns { total, unlocked: [paragraph text] } — merge fields (checked separately) excluded from the text.
async function readUnlockedContent(frame) {
  return frame.evaluate(() => {
    const paras = Array.from(document.querySelectorAll('.th-contentEditorBody .th-paragraph'));
    const unlocked = paras
      .filter((el) => !el.closest('.th-frag-locked'))
      .map((el) => {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('.th-data-value, .th-data-value-editable, .th-control-code-off').forEach((n) => n.remove());
        return (clone.textContent || '').replace(/\s+/g, ' ').trim();
      })
      .filter((t) => t.replace(/[^A-Za-z0-9]/g, '').length >= 3)
      // The editor's own non-printing markers ("Page Break - all", CONFIRMED live 2026-10-14 on DIG200) aren't
      // template wording a user could change.
      .filter((t) => !/^(?:page|section|column) break\b/i.test(t));
    return { total: paras.length, unlocked };
  });
}

// Proves (or disproves) that a paragraph readUnlockedContent reported really can be changed: clicks at its start,
// types one marker character, checks it appeared IN that paragraph, then deletes it and confirms the text is back to
// what it was (Ctrl+Z as a fallback). Per user direction 2026-10-17 — LOCK1 used to rest on the editor's markup alone
// (no .th-frag-locked ancestor). Returns { typed, restored, error }.
const PROBE_CHAR = '§';
async function probeParagraphEditable(frame, page, text) {
  // The editor RE-DRAWS a paragraph once it's clicked/typed into (live DIG23DE 2026-10-17: the tagged element was gone
  // and every read of it timed out), so after typing the document is searched for the probe character instead.
  const tagged = await frame.evaluate(({ t }) => {
    const clean = (el) => { const c = el.cloneNode(true); c.querySelectorAll('.th-data-value, .th-data-value-editable, .th-control-code-off').forEach((n) => n.remove()); return (c.textContent || '').replace(/\s+/g, ' ').trim(); };
    const el = Array.from(document.querySelectorAll('.th-contentEditorBody .th-paragraph'))
      .find((p) => !p.closest('.th-frag-locked') && clean(p) === t);
    if (!el) return false;
    el.setAttribute('data-qa-probe', '1');
    return true;
  }, { t: text }).catch(() => false);
  if (!tagged) return { typed: false, restored: true, error: 'paragraph not found again' };
  // Where is the probe character now? { count, inTarget } — inTarget = a paragraph holding it reads as the target
  // text once the character is taken out.
  const whereIsProbe = () => frame.evaluate(({ ch, t }) => {
    const clean = (el) => { const c = el.cloneNode(true); c.querySelectorAll('.th-data-value, .th-data-value-editable, .th-control-code-off').forEach((n) => n.remove()); return (c.textContent || '').replace(/\s+/g, ' ').trim(); };
    const count = document.body.innerText.split(ch).length - 1;
    const holders = Array.from(document.querySelectorAll('.th-contentEditorBody .th-paragraph')).filter((p) => (p.textContent || '').includes(ch));
    const inTarget = holders.some((p) => clean(p).split(ch).join('').replace(/\s+/g, ' ').trim() === t);
    return { count, inTarget };
  }, { ch: PROBE_CHAR, t: text }).catch(() => ({ count: -1, inTarget: false }));
  try {
    const before = (await whereIsProbe()).count;
    const para = frame.locator('[data-qa-probe="1"]').first();
    const box = await para.boundingBox({ timeout: 3000 }).catch(() => null);
    if (!box) return { typed: false, restored: true, error: 'paragraph not visible' };
    await para.click({ position: { x: 2, y: Math.min(box.height / 2, 8) }, force: true, timeout: 5000 });
    await page.keyboard.press('Home');
    await page.keyboard.type(PROBE_CHAR);
    await page.waitForTimeout(500);
    const after = await whereIsProbe();
    if (after.count <= before) return { typed: false, restored: true };
    const typed = after.inTarget;
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(400);
    let restored = (await whereIsProbe()).count === before;
    if (!restored) {
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(500);
      restored = (await whereIsProbe()).count === before;
    }
    return { typed, restored, ...(typed ? {} : { error: 'typing went into another part of the document' }) };
  } catch (e) {
    return { typed: false, restored: false, error: e.message.split('\n')[0] };
  } finally {
    await frame.evaluate(() => document.querySelectorAll('[data-qa-probe]').forEach((e) => e.removeAttribute('data-qa-probe'))).catch(() => {});
    await page.keyboard.press('Escape').catch(() => {});
  }
}

// ── PDF-overlay forms (DIG220 Claimant Job Description, CONFIRMED live 2026-10-21) ─────────────────
// An overlay template is a page IMAGE (.th-overlay-form > img.th-overlay-image) with absolutely-positioned boxes on
// top. Its data fields are ordinary merge spans (readMergeFields finds them), but its checkboxes and blank lines are
// `.th-overlay-textfield` boxes: an empty, unlocked free-text fragment the user clicks and types into ("X" in a
// checkbox). They carry no merge span, so readMergeFields never saw them — DIG220 showed 4 fields of its 190.
// Returns every unlocked one with its page and box in the overlay image's own pixels (the PDF page at 96 dpi).
async function readOverlayTextFields(frame) {
  return frame.evaluate(() => {
    const out = [];
    Array.from(document.querySelectorAll('.th-contentEditorBody .th-overlay-form')).forEach((form, page) => {
      const img = form.querySelector('img.th-overlay-image');
      const pageW = (img && Number(img.getAttribute('width'))) || form.clientWidth;
      const pageH = (img && Number(img.getAttribute('height'))) || form.clientHeight;
      form.querySelectorAll('.th-overlay-textfield').forEach((el) => {
        if (el.closest('.th-frag-locked') || el.querySelector('.th-frag-locked')) return;
        // A box holding a merge field ("Ashley Heaps" — DIG2118/DIG210, 2026-10-29) is a data field the interactive
        // check already edits, not a blank line; typing "OVn" after its value never took.
        if (el.querySelector('span.th-data-value, span.th-data-value-editable')) return;
        const px = (p) => parseFloat(el.style[p]) || 0;
        const text = (el.textContent || '').replace(/[¶ ]/g, ' ').replace(/\s+/g, ' ').trim();
        out.push({ id: el.id, page, pageW, pageH, left: px('left'), top: px('top'), width: px('width'), height: px('height'), text });
      });
    });
    return out;
  }).catch(() => []);
}

// Types `value` into one overlay box (by its element id, which the editor keeps across re-draws) and reports whether
// that box now holds it. Never throws.
async function typeIntoOverlayField(frame, page, field, value) {
  const box = frame.locator(`#${field.id}`);
  try {
    await box.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await box.click({ position: { x: Math.max(2, field.width / 2), y: Math.max(2, field.height / 2) }, force: true, timeout: 5000 });
    await page.keyboard.press('End');
    await page.keyboard.type(value);
    await page.waitForTimeout(120);
    const now = await box.evaluate((el) => (el.textContent || '').replace(/[¶ ]/g, ' ').replace(/\s+/g, ' ').trim()).catch(() => '');
    if (now.includes(value)) return { typed: true, after: now };
    // Tiny neighbouring boxes (DIG2118 "OV50OV51", 2026-10-29): the click focused the next box and the text went there.
    const neighbour = await box.evaluate((el, v) => Array.from((el.closest('.th-overlay-form') || document).querySelectorAll('.th-overlay-textfield'))
      .some((o) => o !== el && (o.textContent || '').includes(v)), value).catch(() => false);
    return { typed: false, after: now, landedInNeighbour: neighbour };
  } catch (e) {
    return { typed: false, after: '', error: e.message.split('\n')[0] };
  }
}

// ── 5. Read the Identifier off Document Properties — the S3 lookup key ─────────────────────────────
async function readDocumentPropertiesIdentifier(page) {
  const row = page.locator('div, tr').filter({ hasText: /^Identifier$/ }).last();
  const text = await row.locator('..').innerText().catch(() => '');
  const m = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (!m) throw new Error(`INTERACTIVE_NO_IDENTIFIER: could not find a GUID-shaped Identifier on Document Properties (row text: "${text.slice(0, 200)}")`);
  return m[0];
}

// ── 6. Document Map: a template's other pages (enclosures) ──────────────────────────────────────────
// CONFIRMED live 2026-10-29 (DIG122A): the right-hand "Document Map" tab (li[data-toolid="document"]) lists
// every enclosure of the document as an accordion header (a[data-collapse] > .th-ui-accordion-panel-title);
// the editor shows ONE enclosure at a time - clicking a header swaps the document pane to that enclosure
// ("Loading..." while it renders) and its own merge fields replace the previous ones in the DOM (22 / 5 / 4 /
// 2 / 3 fields on DIG122A's five). The expanded Choices panel overlaps the tab strip and swallows a real
// pointer click, so both clicks are DOM clicks.
async function listDocumentMapEntries(frame) {
  const tab = frame.locator('li[data-toolid="document"]');
  if (!await tab.count().catch(() => 0)) return [];
  await tab.evaluate((e) => e.click()).catch(() => {});
  const headers = frame.locator('.th-de-docmap-accordion a[data-collapse]');
  await headers.first().waitFor({ state: 'attached', timeout: 10000 }).catch(() => {});
  return headers.evaluateAll((as) => as.map((a) => {
    const t = a.querySelector('.th-ui-accordion-panel-title');
    return (t ? t.textContent : a.textContent || '').replace(/\s+/g, ' ').trim();
  })).catch(() => []);
}

// Opens enclosure #i and waits until it has fully loaded: header expanded, no "Loading" text, and the editor's
// merge-field count unchanged across two reads 1.5s apart. Returns false if it never settles.
async function openDocumentMapEntry(frame, page, i, { timeoutMs = 60000 } = {}) {
  const header = frame.locator('.th-de-docmap-accordion a[data-collapse]').nth(i);
  await header.evaluate((e) => e.click());
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  let lastState = null;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1500);
    const state = await frame.evaluate(() => ({
      // A VISIBLE "Loading…" element only — the editor keeps hidden "Loading" text in its DOM all the time.
      loading: [...document.querySelectorAll('body *')].filter((e) => e.children.length === 0 && /^\s*Loading/i.test(e.textContent || '') && !/complete/i.test(e.textContent || '')
        && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden').map((e) => `${e.tagName}.${e.className}: ${e.textContent.trim().slice(0, 40)}`)[0] || false,
      count: document.querySelectorAll('span.th-data-value-editable, span.th-data-value').length,
    })).catch(() => ({ loading: true, count: -1 }));
    const expanded = await header.getAttribute('aria-expanded').catch(() => null);
    if (expanded === 'true' && !state.loading && state.count === last) return true;
    last = state.loading ? -1 : state.count;
    lastState = { expanded, ...state };
  }
  console.log(`[SmartComm] Document Map entry ${i} did not settle: ${JSON.stringify(lastState)}`);
  return false;
}

module.exports = {
  clickInteractiveAndWaitForEditor, getEditorFrame, readMergeFields, inspectAndMaybeEdit,
  saveChanges, completeDocument, dismissAnyPopups, readDocumentPropertiesIdentifier, saveDiagnostic,
  installDialogAutoAccept, selectAllYesNoChoices, readUnlockedContent, probeParagraphEditable,
  readOverlayTextFields, typeIntoOverlayField, listDocumentMapEntries, openDocumentMapEntry,
};
