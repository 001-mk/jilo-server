import { outageHeaders } from './outage-page.js';

export const statusHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': outageHeaders['Content-Security-Policy'],
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  Vary: 'Accept',
};

export function requestsJson(accept = '') {
  return accept.includes('application/json') && !accept.includes('text/html');
}

export function statusPage(prefix: string, started: number) {
  const base = '/' + prefix.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const elapsed = Math.max(1, Math.round(performance.now() - started));
  const checked = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const platform = process.env.VERCEL === '1' ? 'Vercel' : 'Node.js';
  const layer = `<path fill="#fff" d="M20 49v20q0 4 4 6l78 34q8 4 16 0l78-34q4-2 4-6V49"/>
    <path fill="#b2e6d3" d="M110 90v21l86-36q4-2 4-6V49Z"/>
    <path fill="#f2fff9" d="M24 45 102 12q8-4 16 0l78 33q8 4 0 8l-78 34q-8 4-16 0L24 53q-8-4 0-8Z"/>
    <path d="m37 69 25 11m9 4 5 2" stroke-width="4"/>
    <path d="m160 77 4-2m8-3 4-2m8-3 4-2" stroke="#087c5d" stroke-width="5"/>`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta http-equiv="refresh" content="60">
<title>Server status · Jilo</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f8fa;color:#172733;font:15px/1.5 system-ui,sans-serif}
main{width:min(920px,92%);margin:clamp(24px,6vh,70px) auto 28px}
header,nav,.row,footer,.brand,.state,a{display:flex;align-items:center}
header,nav,.row,footer{justify-content:space-between}header{margin-bottom:28px}
.brand{gap:12px;font-size:24px;font-weight:800;letter-spacing:-1px}
.brand span{border-left:1px solid #ccd6dc;padding-left:15px;margin-left:4px;font-size:15px;letter-spacing:0;color:#536473;font-weight:500}
a{gap:8px;color:#244053;text-decoration:none;font-weight:600;font-size:14px}
a:hover{text-decoration:underline}a:focus-visible{outline:3px solid #16816c;outline-offset:4px}
.refresh{background:white;border:1px solid #d9e0e6;border-radius:10px;padding:9px 15px;box-shadow:0 2px 3px #16304608}
section,article{background:white;border:1px solid #dce4e9;border-radius:20px;overflow:hidden}
section{position:relative;isolation:isolate;padding:40px;background:linear-gradient(108deg,#edfbf4 30%,#cbefdf);border-color:#bee7d6}
section:before{content:"";position:absolute;inset:0;background:radial-gradient(#19775635 1px,transparent 1.3px) 0 0/14px 14px;mask-image:linear-gradient(90deg,transparent 38%,black);z-index:-1}
.state{gap:10px;color:#08624d;font-size:13px;letter-spacing:.1em;font-weight:700;text-transform:uppercase}
.state:before{content:"";background:#08966b;box-shadow:0 0 0 5px #0699661c;width:10px;height:10px;border-radius:50%}
h1{font-size:clamp(32px,5vw,48px);letter-spacing:-.05em;line-height:1.1;margin:18px 0 10px;color:#0a3d34}
p{margin:0;color:#3b605a;font-size:16px}.rack{position:absolute;height:88%;right:6%;top:6%;z-index:-1}
.grid{display:grid;grid-template-columns:1.18fr 1fr;gap:20px;margin-top:20px}
article{padding:25px 28px}h2{font-size:18px;margin:0 0 12px;letter-spacing:-.03em}
.row{gap:10px;padding:17px 0;border-bottom:1px solid #ecf0f3}
.row:last-child{border:0;padding-bottom:0}
.service{display:flex;align-items:center;gap:12px;font-weight:600}
.service svg{width:38px;height:38px;padding:8px;background:#f2f5f8;border-radius:10px;color:#43596b}
small{display:block;color:#657684;font-size:13px;font-weight:400}
b{font-size:13px;color:#067454;background:#eaf9f2;border-radius:20px;padding:5px 10px;font-weight:600}
nav{margin-top:20px;gap:12px;justify-content:flex-start}nav a{color:#087356;font-size:13px}
dl{margin:0}dt{color:#566a7b}dd{margin:0;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
dl .row{padding:12px 0;font-size:14px}
footer{gap:10px;flex-wrap:wrap;margin:20px 2px;color:#607483;font-size:13px}
@media(max-width:760px){.grid{grid-template-columns:1fr;gap:14px;margin-top:14px}.rack{right:1%;height:72%;top:14%}section{padding:28px}section p{max-width:55%}}
@media(max-width:580px){header{margin-bottom:18px}.brand{font-size:21px;gap:8px}.brand span{padding-left:10px;font-size:13px}.refresh{font-size:13px;padding:8px 10px}article,section{padding:21px}.rack{height:80px;top:7px;right:10px}h1{margin-top:39px}section p{max-width:none;font-size:14px}footer{font-size:12px}.service{gap:8px;font-size:14px}.row{flex-wrap:wrap}}
</style></head>
<body><main><header>
<div class="brand"><svg aria-hidden="true" width="34" height="34" viewBox="0 0 34 34"><rect width="34" height="34" rx="10" fill="#103e36"/><path d="M21 13v7a6 6 0 0 1-12 0" fill="none" stroke="white" stroke-width="4" stroke-linecap="round"/><circle cx="21" cy="7.5" r="2.5" fill="#66e5ae"/></svg>Jilo<span>Server status</span></div>
<a class="refresh" href="/"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M20 10a8 8 0 1 0-1 7M20 4v6h-6"/></svg>Refresh</a></header>
<section>
<svg class="rack" viewBox="0 0 226 195" stroke="#185347" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
<path d="m12 139 98 44 100-44-100-44Z" fill="#69bc9f" stroke="none" opacity=".35"/>
<g transform="translate(0 60)">${layer}</g><g transform="translate(0 32)">${layer}</g>
<g transform="translate(0 4)">${layer}</g>
<circle cx="110" cy="54" r="24" fill="#07805c" stroke="#fff" stroke-width="4"/><path d="m99 54 8 8 15-16" fill="none" stroke="white" stroke-width="5"/>
</svg>
<div class="state">Operational</div><h1>Server online</h1><p>The API is responding and PostgreSQL is connected.</p></section>
<div class="grid">
<article><h2>Service health</h2>
<div class="row"><div class="service"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h3M6 17.5h3"/></svg><div>Marketplace API<small>NestJS</small></div></div><b>Online</b></div>
<div class="row"><div class="service"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0"/></svg><div>Database<small>PostgreSQL</small></div></div><b>Connected</b></div>
<nav aria-label="JSON health endpoints"><a href="${base}/health/live">Liveness JSON ↗</a><a href="${base}/health/ready">Readiness JSON ↗</a></nav></article>
<article><h2>Server details</h2><dl>
<div class="row"><dt>Platform</dt><dd>${platform}</dd></div>
<div class="row"><dt>Runtime</dt><dd>Node.js</dd></div>
<div class="row"><dt>API path</dt><dd><code>${base}</code></dd></div>
<div class="row"><dt>Readiness check</dt><dd>${elapsed} ms</dd></div>
</dl></article></div>
<footer><span>Last checked ${checked} UTC</span><span>Refreshes every minute</span></footer>
</main></body></html>`;
}
