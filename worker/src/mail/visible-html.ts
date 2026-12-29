import { Parser } from 'htmlparser2';

const BLOCKS = new Set(['div', 'p', 'table', 'tr', 'td', 'th', 'br', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dt', 'dd', 'pre', 'blockquote', 'header', 'footer', 'main', 'ul', 'ol', 'dl', 'figcaption', 'section', 'article', 'hr']);
const VOID_BLOCKS = new Set(['br', 'hr']);
export const HIDDEN_STYLE = /(?:^|[;\s])(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|opacity\s*:\s*0(?![.0-9])|font-size\s*:\s*0(?:px|pt|em|rem|%)?(?![.0-9])|max-height\s*:\s*0(?:px|em|rem|%)?(?![.0-9]))(?=$|[;\s!])/i;
const QUOTE_IDS = new Set(['divrplyfwdmsg', 'appendonsend']);
export interface VisibleLink { href: string; text: string; pos?: number }
export function visibleHtml(html: string, { quotes = false } = {}) {
  const stack: { tag: string; hidden: boolean }[] = [];
  const parts: string[] = [];
  const rawLinks: { href: string; text: string; rawStart: number; firstTextRaw: number }[] = [];
  let rawLen = 0;
  const pushPart = (s: string) => {
    const lf = s.replace(/\r\n?/g, '\n');
    if (!lf) return;
    parts.push(lf);
    rawLen += lf.length;
  };
  let limited = false, linksLimited = false, nodes = 0;
  let link: { href: string; text: string; rawStart: number; firstTextRaw: number } | null = null;
  const parser = new Parser({
    onopentag(tag, attributes) {
      if (++nodes > 100000 || stack.length > 256) { limited = true; parser.pause(); return; }
      const id = (attributes.id || '').toLowerCase();
      // quotes: a forwarded message is wrapped like quoted history; keep it visible.
      const hidden = Boolean(stack.at(-1)?.hidden || ['script', 'style', 'head', 'title', 'template', 'noscript', ...(quotes ? [] : ['blockquote'])].includes(tag)
        || Object.hasOwn(attributes, 'hidden') || attributes['aria-hidden'] === 'true'
        || HIDDEN_STYLE.test(attributes.style || '')
        || !quotes && (QUOTE_IDS.has(id) || /\b(?:gmail_quote|yahoo_quoted|moz-cite-prefix)\b/.test(attributes.class || '')));
      stack.push({ tag, hidden });
      if (!hidden && BLOCKS.has(tag)) pushPart('\n');
      if (!hidden && tag === 'a') link = { href: attributes.href || '', text: '', rawStart: rawLen, firstTextRaw: -1 };
    },
    ontext(text) {
      if (!stack.at(-1)?.hidden) {
        if (link && link.firstTextRaw < 0) {
          const m = /\S/.exec(text);
          if (m) {
            const lfPrefix = text.slice(0, m.index).replace(/\r\n?/g, '\n');
            link.firstTextRaw = rawLen + lfPrefix.length;
          }
        }
        pushPart(text);
        if (link) link.text += text;
      }
    },
    onclosetag(tag) {
      const current = stack.pop();
      if (!current?.hidden && tag === 'a' && link) { if (rawLinks.length < 256) rawLinks.push(link); else linksLimited = true; link = null; }
      if (!current?.hidden && BLOCKS.has(tag) && !VOID_BLOCKS.has(tag)) pushPart('\n');
    }
  }, { decodeEntities: true });
  parser.end(html);
  const raw = parts.join('');
  // Single-pass collapse + layoutText mapping: text stays completely free of
  // placeholders, while layoutText inserts U+FFFC for textless anchors (e.g.
  // image buttons) so paragraph/line boundaries never drift or fold away.
  const order = rawLinks.map((item, idx) => ({
    idx,
    anchorRaw: item.firstTextRaw >= 0 ? item.firstTextRaw : item.rawStart,
    hasText: item.firstTextRaw >= 0
  })).sort((a, b) => a.anchorRaw - b.anchorRaw);
  const mapped = new Array<number>(rawLinks.length);
  const outParts: string[] = [];
  const layoutParts: string[] = [];
  let outLen = 0, wsRun = false, nlRun = 0;
  let layoutLen = 0, layoutWsRun = false, layoutNlRun = 0;
  let k = 0;
  for (let i = 0; i < raw.length; i++) {
    while (k < order.length && order[k].anchorRaw <= i) {
      if (order[k].hasText) {
        mapped[order[k].idx] = layoutLen;
      } else {
        layoutWsRun = false;
        layoutNlRun = 0;
        mapped[order[k].idx] = layoutLen;
        layoutParts.push('\uFFFC');
        layoutLen++;
      }
      k++;
    }
    const ch = raw[i];
    if (ch === '\n') {
      wsRun = false;
      if (++nlRun <= 2) { outParts.push('\n'); outLen++; }
      layoutWsRun = false;
      if (++layoutNlRun <= 2) { layoutParts.push('\n'); layoutLen++; }
    } else if (ch === ' ' || ch === '\t') {
      nlRun = 0;
      if (!wsRun) { wsRun = true; outParts.push(' '); outLen++; }
      layoutNlRun = 0;
      if (!layoutWsRun) { layoutWsRun = true; layoutParts.push(' '); layoutLen++; }
    } else {
      wsRun = false;
      nlRun = 0;
      outParts.push(ch);
      outLen++;
      layoutWsRun = false;
      layoutNlRun = 0;
      layoutParts.push(ch);
      layoutLen++;
    }
  }
  while (k < order.length) {
    if (order[k].hasText) {
      mapped[order[k].idx] = layoutLen;
    } else {
      layoutWsRun = false;
      layoutNlRun = 0;
      mapped[order[k].idx] = layoutLen;
      layoutParts.push('\uFFFC');
      layoutLen++;
    }
    k++;
  }
  const text = outParts.join('').trim();
  const layoutCollapsed = layoutParts.join('');
  const layoutLeadMatch = /^\s+/.exec(layoutCollapsed);
  const layoutLead = layoutLeadMatch ? layoutLeadMatch[0].length : 0;
  const layoutText = layoutCollapsed.trim();
  const links: VisibleLink[] = [];
  for (let i = 0; i < rawLinks.length; i++) {
    const pos = layoutText.length === 0
      ? 0
      : mapped[i] < layoutLead
        ? -1
        : Math.min(layoutText.length - 1, mapped[i] - layoutLead);
    links.push({ href: rawLinks[i].href, text: rawLinks[i].text, pos });
  }
  return { text, layoutText, links, limited, linksLimited };
}
