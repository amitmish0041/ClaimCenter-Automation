// scripts/smartSummarySso.js - headed, once per tier: sign in to the Smart Claim Overview (SSO) so runSmartSummary.js can reuse the session.
//   CC_TIER=dev node scripts/smartSummarySso.js   -> log in, open a claim, click Smart Claim Overview, finish SSO, close the window.
process.env.CC_ENV='cloud'; // Smart Claim Overview exists only in CC Cloud; .env may default to on-prem
const { chromium } = require('playwright'); const os=require('os'),path=require('path'),fs=require('fs');
const S=path.join(os.homedir(),'.claimcenter-runner',`cc-cloud-sso-${process.env.CC_TIER||'dev'}.json`);
const URL=`https://cc-${process.env.CC_TIER||'dev'}-dngldev.donegal.beta5-andromeda.guidewire.net/ClaimCenter.do`;
(async()=>{const b=await chromium.launch({headless:false,args:['--start-maximized']});const ctx=await b.newContext({viewport:null});const p=await ctx.newPage();
await p.goto(URL);await p.waitForTimeout(5000);
// FE testing always runs as the user's own login (CC_TEST_USER / CC_DEV_USER), never the shared benjsmit account.
require('dotenv').config({path:path.join(__dirname,'..','.env'),quiet:true});const tier=process.env.CC_TIER||'dev';const U=tier==='dev'?process.env.CC_DEV_USER:process.env.CC_TEST_USER;const P=tier==='dev'?process.env.CC_DEV_PASS:process.env.CC_TEST_PASS;
if(U&&P&&await p.locator('input[type=password]').count()){await p.locator('input[type=text], input[name*=username i]').first().fill(U);await p.locator('input[type=password]').first().fill(P);await p.keyboard.press('Enter');await p.waitForTimeout(5000);console.log('LOGGED IN AS',U);}

// Open a claim and Smart Claim Overview, and pre-fill the user's SSO e-mail (SSO_EMAIL) on the Okta page; password/MFA stay manual.
const EMAIL=process.env.SSO_EMAIL||'amitmishra@donegalgroup.com';const CLAIM=process.env.SSO_CLAIM||'CA-PA-01-26-0748955';
if(!process.env.SSO_MANUAL)try{const ss=require('../helpers/smartSummary/smartSummary');await ss.openClaim(p,CLAIM);await p.getByText('Smart Claim Overview',{exact:true}).first().click({timeout:15000});console.log('OPENED Smart Claim Overview on',CLAIM);}catch(e){console.log('open claim manually:',e.message.split('\n')[0]);}
let done=false;const fillEmail=async()=>{for(const pg of ctx.pages())for(const fr of pg.frames()){try{const box=fr.locator('input[name="identifier"], input[name="username"], input[type="email"], input[autocomplete="username"]').first();if(!done&&/okta|sso|login\.microsoftonline/i.test(fr.url())&&await box.isVisible({timeout:300})){await box.fill(EMAIL);done=true;clearInterval(emailTimer);const nx=fr.locator('input[type="submit"], button[type="submit"]').first();if(await nx.isVisible().catch(()=>false))await nx.click().catch(()=>{});console.log('FILLED SSO e-mail');}}catch(e){}}};
const emailTimer=setInterval(()=>fillEmail().catch(()=>{}),2000);b.on('disconnected',()=>clearInterval(emailTimer));
console.log('READY: sign in, open a CA claim, click Smart Claims Overview, sign in there, then close the window.');
const urls=new Set();ctx.on('page',np=>np.on('framenavigated',f=>urls.add(f.url().split('?')[0])));p.on('framenavigated',f=>urls.add(f.url().split('?')[0]));
let open=true;b.on('disconnected',()=>open=false);
const t0=Date.now();while(open&&Date.now()-t0<20*60000){try{await ctx.storageState({path:S});}catch(e){break;}await new Promise(r=>setTimeout(r,10000));}
console.log('SAVED',S);console.log('URLS',[...urls].join('\n'));if(open)await b.close();})().catch(e=>{console.error('ERR',e.message);process.exit(1)});
