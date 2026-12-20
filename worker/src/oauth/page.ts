// The one HTML page of femtocms: the human pastes a key so an app can get its own. No external assets, no script.

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

const CSS =
  "body{font:16px/1.6 system-ui,sans-serif;margin:0;color:#222;background:#fafafa}" +
  "main{max-width:28rem;margin:2rem auto;padding:1.25rem;background:#fff;border:1px solid #ddd;border-radius:8px}" +
  "h1{font-size:1.2rem;margin:0 0 1rem}p{margin:.5rem 0;overflow-wrap:anywhere}.site{color:#666;font-size:.9rem;margin:0 0 .25rem}" +
  ".warn{background:#fff4e5;border:1px solid #f0b46c;padding:.5rem;border-radius:4px}" +
  ".err{background:#fdecec;border:1px solid #e08080;padding:.5rem;border-radius:4px}" +
  "label{display:block;margin:1rem 0 .25rem;font-weight:600}" +
  "input[type=password],input[type=text]{width:100%;box-sizing:border-box;font:inherit;padding:.5rem;border:1px solid #bbb;border-radius:4px}" +
  ".row{display:flex;gap:.5rem;margin-top:1rem}button{font:inherit;padding:.5rem 1rem;border-radius:4px;border:1px solid #888;background:#fff}" +
  "button[value=connect]{background:#222;color:#fff;border-color:#222}";

const shell = (siteName: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">` +
  `<title>Connect an app to ${esc(siteName)}</title><style>${CSS}</style></head>` +
  `<body><main><p class="site">${esc(siteName)} (femtocms)</p>${body}</main></body></html>`;

/** The consent page. `hidden` carries the OAuth request to the POST; the key field always starts empty. */
export function renderAuthorizePage(args: {
  siteName: string; clientName: string; clientHost: string; redirectHost: string; loopback: boolean;
  hidden: Record<string, string>; error?: string;
}): string {
  const fields = Object.entries(args.hidden)
    .map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`)
    .join("");
  return shell(args.siteName,
    `<h1>${esc(args.clientName)} wants to use this femtocms site with your key</h1>` +
    `<p>App: <strong>${esc(args.clientHost)}</strong></p>` +
    `<p>After you connect, you will be sent back to <strong>${esc(args.redirectHost)}</strong>.</p>` +
    (args.loopback ? `<p class="warn">That address is on this computer (localhost). Connect only if you started this app yourself.</p>` : "") +
    `<p>The app gets its own key with your role. Your key is not given to it.</p>` +
    (args.error ? `<p class="err" role="alert">${esc(args.error)}</p>` : "") +
    `<form method="post" action="/oauth/authorize">${fields}` +
    `<label for="key">femtocms key or invitation</label>` +
    `<input type="password" id="key" name="key" autocomplete="off" spellcheck="false" autofocus>` +
    `<div class="row"><button type="submit" name="action" value="connect">Connect</button>` +
    `<button type="submit" name="action" value="cancel">Cancel</button></div></form>`);
}

/** The key an invitation became, shown once. Continue posts it back as the pasted key; the app never gets it. */
export function renderKeyPage(args: { siteName: string; clientName: string; userName: string; key: string; hidden: Record<string, string> }): string {
  const fields = Object.entries(args.hidden)
    .map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`)
    .join("");
  return shell(args.siteName,
    `<h1>Your femtocms key</h1>` +
    `<p>Your invitation is now your own key for ${esc(args.siteName)}, as ${esc(args.userName)}. It is shown only this once: save it now in ` +
    `a password manager or the OS keychain, never in a chat or an AI&#39;s memory.</p>` +
    `<label for="newkey">Your key</label>` +
    `<input type="text" id="newkey" readonly value="${esc(args.key)}" autocomplete="off" spellcheck="false">` +
    `<p>${esc(args.clientName)} does not get this key: when you continue, it gets a key of its own.</p>` +
    `<form method="post" action="/oauth/authorize">${fields}<input type="hidden" name="key" value="${esc(args.key)}">` +
    `<div class="row"><button type="submit" name="action" value="connect">Continue to ${esc(args.clientName)}</button>` +
    `<button type="submit" name="action" value="cancel">Cancel</button></div></form>`);
}

/** A request that cannot be sent back to the app (unknown client, unlisted redirect): only a message. */
export function renderErrorPage(siteName: string, message: string): string {
  return shell(siteName, `<h1>This app cannot connect</h1><p class="err" role="alert">${esc(message)}</p>`);
}
