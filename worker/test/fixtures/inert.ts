// A checker for rendered Markdown: the HTML may only hold the writer's tags and attributes, and no link or image whose
// URL a browser would run with a scheme other than http, https, mailto or tel.

const TAGS = new Set(
  "p a img em strong del code pre ul ol li table thead tbody tr th td blockquote h1 h2 h3 h4 h5 h6 br hr".split(" "),
);
const ATTRS = new Set("href src alt title align class start".split(" "));
const SCHEMES = new Set(["http", "https", "mailto", "tel"]);

// Named character references that decode to ASCII (the only ones that can spell or split a scheme; `&fjlig;` is "fj").
// A browser decodes any other name to a non-ASCII character, which ends a scheme just as the undecoded `&` does here.
const NAMED: Record<string, string> = {
  Tab: "\t", NewLine: "\n", excl: "!", quot: '"', QUOT: '"', num: "#", dollar: "$", percnt: "%", amp: "&", AMP: "&",
  apos: "'", lpar: "(", rpar: ")", ast: "*", midast: "*", plus: "+", comma: ",", period: ".", sol: "/", colon: ":",
  semi: ";", lt: "<", LT: "<", equals: "=", gt: ">", GT: ">", quest: "?", commat: "@", lsqb: "[", lbrack: "[",
  bsol: "\\", rsqb: "]", rbrack: "]", Hat: "^", lowbar: "_", UnderBar: "_", grave: "`", DiacriticalGrave: "`",
  lcub: "{", lbrace: "{", verbar: "|", vert: "|", VerticalLine: "|", rcub: "}", rbrace: "}", fjlig: "fj",
};

const codePoint = (n: number) =>
  n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? "\ufffd" : String.fromCodePoint(n);

/** An attribute value as a browser decodes it: named, decimal and hex references (numeric ones also without `;`). */
function decodeAttr(value: string): string {
  return value.replace(/&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|([A-Za-z][A-Za-z0-9]*);)/g, (whole, dec, hex, name) => {
    if (dec !== undefined) return codePoint(Number(dec));
    if (hex !== undefined) return codePoint(parseInt(hex, 16));
    return NAMED[name] ?? whole;
  });
}

function assertSafeUrl(value: string, html: string): void {
  // Browsers ignore whitespace and control characters inside a scheme; dropping them everywhere is stricter still.
  const url = decodeAttr(value).replace(/[\u0000- \u007f-\u009f]/g, "");
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1].toLowerCase();
  if (scheme !== undefined && !SCHEMES.has(scheme)) throw new Error(`unsafe URL ${JSON.stringify(value)} in ${JSON.stringify(html)}`);
}

const TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9]*)([^<>]*)>/y;
const ATTR_RE = /\s+([A-Za-z][A-Za-z0-9-]*)="([^"]*)"/y;

/**
 * Throws unless `html` is inert: every tag in the writer's set, every attribute in its set and double-quoted, every
 * `href`/`src` without a scheme or with http, https, mailto or tel (decoded as a browser would), and no `<` in text.
 */
export function assertInert(html: string): void {
  function fail(why: string): never {
    throw new Error(`${why} in ${JSON.stringify(html)}`);
  }
  for (let at = html.indexOf("<"); at !== -1; at = html.indexOf("<", at)) {
    TAG_RE.lastIndex = at;
    const tag = TAG_RE.exec(html);
    if (!tag) fail(`"<" in text at ${at}`);
    const [whole, closing, name, attrs] = tag;
    if (!TAGS.has(name)) fail(`tag <${closing}${name}>`);
    if (closing && attrs !== "") fail(`attributes on </${name}>`);
    let pos = 0;
    while (pos < attrs.length) {
      ATTR_RE.lastIndex = pos;
      const attr = ATTR_RE.exec(attrs);
      if (!attr) fail(`malformed or unquoted attribute ${JSON.stringify(attrs.slice(pos))}`);
      const [, attrName, value] = attr;
      if (!ATTRS.has(attrName)) fail(`attribute ${attrName}`);
      if (attrName === "href" || attrName === "src") assertSafeUrl(value, html);
      pos = ATTR_RE.lastIndex;
    }
    at += whole.length;
  }
}
