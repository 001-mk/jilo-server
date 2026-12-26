import type { RequestHandler, Response } from 'express';

// Keep the fallback self-contained so a database or asset outage cannot break the page.
const unavailable = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="10">
<title>Temporarily unavailable</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(ellipse at top,#fff0dc,transparent 65%),#fffcf8;
color:#192331;font:16px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;min-height:100dvh}
main{text-align:center;padding:40px 22px;max-width:500px}
svg{width:216px;max-width:90%;height:auto}
h1{font-size:clamp(30px,6vw,42px);line-height:1.12;letter-spacing:-.045em;margin:24px 0 14px}
p{color:#586271;margin:0 auto 28px;max-width:370px}
a{display:inline-block;text-decoration:none;background:#192331;color:white;border-radius:14px;
padding:13px 32px;font-weight:650;box-shadow:0 5px 12px #19233118}
a:hover{background:#354254}a:focus-visible{outline:3px solid #ff7900;outline-offset:4px}
small{display:block;color:#616978;margin-top:18px;font-size:14px}
</style></head>
<body><main>
<svg viewBox="0 0 216 132" fill="none" stroke="#192331" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<circle cx="108" cy="66" r="65" fill="#ffe4c4" stroke="none"/>
<path d="M5 111Q31 111 31 90V78Q31 66 46 66M170 66Q185 66 185 54V42Q185 21 211 21"/>
<path d="M81 44H66a22 22 0 0 0 0 44h15z" fill="#fff"/>
<path d="M135 44h15a22 22 0 0 1 0 44h-15z" fill="#ff922e"/>
<path d="M81 57h14M81 75h14M146 56v20"/>
<path d="M108 24v10m-24-3 7 8m41-8-7 8m-17 59v10m-17-15-7 8m41-8 7 8" stroke="#e56800"/>
</svg>
<h1>We’ll be back soon</h1>
<p>We can’t reach the store right now. We’ll take you there as soon as the connection returns.</p>
<a href="/">Try again</a>
<small>Checking again every 10 seconds</small>
</main></body></html>`;

export function showUnavailable(res: Response) {
  res.set('Cache-Control', 'no-store');
  res.set('Retry-After', '10');
  res.set(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  res.status(503).type('html').send(unavailable);
}

export function serverPage(ready: () => Promise<unknown>, storefront: string): RequestHandler {
  return async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await ready();
    } catch {
      return showUnavailable(res);
    }
    res.redirect(302, storefront);
  };
}
