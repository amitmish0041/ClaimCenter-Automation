# ClaimCenter Automation

Playwright automation for Donegal ClaimCenter (On-Prem and Cloud): FNOL, financials, approval routing, claim lifecycle, regression, OneInc, SmartCOMM, plus the **Runner** desktop app (`electron-app/`).

## Working on your own copy (teammates)

Fork this repo, clone **your fork**, and push to your fork only. Nothing you do there changes the owner's runs or the team's installed Runner. To offer a change back, open a pull request.

```powershell
git clone https://github.com/<your-account>/ClaimCenter-Automation.git
cd ClaimCenter-Automation
npm install
npx playwright install chromium
copy .env.example .env     # then fill in YOUR OWN logins
```

## Setup (`.env`)

`.env` is never committed. Fill these in with your own values:

- **ClaimCenter:** `CC_ENV` (onprem | cloud), `CC_TIER` (test | dev), `CC_BASE_URL_*`, `CC_USER`, `CC_PASS`, `CC_ASSIGNEE_NAME`
- **Test policies:** `POLICY_<LOB>_<STATE>`. Agree with the team which policies and claims you use, because QA/TEST data is shared.
- **E-mail reports:** `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_TO` (set this to **your** address), `EMAIL_FROM`

Some features read extra variables (OneInc, ContactManager, approver logins, Jira). Add them only if you work on those areas, with your own credentials.

## Running

```powershell
npm run test:fnol          # one suite (see package.json for the rest)
npm run run:cloud          # all tests against Cloud
npm run dev:cloud          # Cloud DEV tier
npm run test:report        # open the last HTML report
```

Target **QA / TEST / DEV only**. Never point the scripts at production.

## Things that are shared — don't touch them from your copy

- **Releases:** the team Runner updates itself from this repo's releases (`npm run release:code` / `release` in `electron-app/`). Publishing needs the owner's `GH_TOKEN`. Don't run these from a fork.
- **Shared drive data:** `V:\Amit Int\...` holds the live SmartCOMM run history and mapping docs, the S3 sign-in session, and the OneInc test-claim stock. Point your copy at your own folders instead (for example `SMARTCOMM_DATA_DIR`), or you will change or use up the owner's data.
- **Scheduled tasks:** don't copy the owner's Task Scheduler jobs, such as the OneInc rerun or the nightly data top-up.

## Layout

- `tests/`: Playwright specs: FNOL, Financials, ApprovalRouting, Regression, lob, cloud, smartComm
- `helpers/`: page helpers and flows: fnol, financials, oneInc, smartComm, s3Download, regression, proNav, smartSummary
- `fixtures/`, `reporters/`: test data and Excel / compare reports
- `electron-app/`: the Runner desktop app (see its own README)
