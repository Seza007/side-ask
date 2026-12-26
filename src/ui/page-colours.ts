import { STUDIO } from '../contracts';

/** The colours that the pages take over. Solid ones: menus and bars of a page lie over its own text. */
export interface Palette {
  base: string;
  raised: string;
  text: string;
  accent: string;
}

/** Runs in every page. It leaves the content alone, which has an address of its own, and replaces what it set before. */
const APPLY = (css: string): string => `(() => {
  if (location.hostname !== '127.0.0.1' && !location.hostname.endsWith('.type.localhost')) return;
  const sheet = window.__sideAskColours ??= new CSSStyleSheet();
  sheet.replaceSync(${JSON.stringify(css)});
  const adopt = (root) => { if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]; };
  adopt(document);
  for (const { shadowRoot } of document.querySelectorAll('*')) if (shadowRoot) adopt(shadowRoot);
  if (window.__sideAskShadows) return;
  window.__sideAskShadows = true;
  // The boxes for comments come later, each in a shadow root, and set the styles of that right after they made it.
  const { attachShadow } = Element.prototype;
  Element.prototype.attachShadow = function (options) {
    const root = attachShadow.call(this, options);
    queueMicrotask(() => adopt(root));
    return root;
  };
})(); 0`;

/** The names under which the editors keep a colour. */
const NAMES: Record<string, string[]> = {
  base: ['open-artifacts-canvas', 'open-artifacts-surface', 'chrome-stage', 'doc-ground', 'doc-page'],
  raised: ['open-artifacts-surface-2', 'chrome-card', 'chrome-tip', 'doc-card', 'doc-tip'],
  text: ['open-artifacts-fg', 'chrome-fg', 'chrome-tip-fg', 'doc-fg', 'doc-text', 'doc-tip-fg'],
  muted: ['open-artifacts-fg-muted', 'chrome-secondary', 'doc-secondary'],
  subtle: ['open-artifacts-fg-subtle', 'chrome-muted', 'doc-muted'],
  line: ['open-artifacts-line', 'chrome-line', 'chrome-sep', 'doc-line', 'doc-rule', 'doc-table-rule'],
  strong: ['open-artifacts-line-strong', 'chrome-field-ring-strong', 'doc-field-ring', 'doc-quote-rule'],
  hover: ['open-artifacts-hover', 'chrome-hover', 'chrome-field', 'doc-hover', 'doc-field', 'doc-code-bg', 'doc-code-block-bg', 'doc-code-inline-bg', 'doc-table-head'],
  accent: ['open-artifacts-select', 'color-chrome-accent', 'chrome-pressed-fg', 'doc-accent', 'doc-link', 'doc-pressed-fg'],
  soft: ['chrome-pressed', 'doc-pressed', 'doc-selected'],
};

/** The same for the boxes with comments, which all editors share. */
const COMMENT_NAMES: Record<string, string[]> = {
  base: ['surface-1', 'on-primary', 'on-accent', 'tooltip-fg'],
  raised: ['surface-2', 'surface-3', 'surface-popover'],
  text: ['text-primary', 'tooltip-bg'],
  muted: ['text-secondary'],
  subtle: ['text-muted'],
  line: ['border', 'fill-control'],
  strong: ['border-strong', 'border-stronger'],
  hover: ['alpha-1', 'neutral', 'fill-secondary', 'fill-secondary-hover', 'fill-ghost-hover', 'fill-field', 'fill-disabled'],
  accent: ['text-accent', 'fill-primary', 'fill-primary-hover', 'fill-accent', 'fill-accent-hover'],
  soft: ['tint-accent'],
};

/** What asks for a change in the page itself. The field below the page does that for every kind. */
const OWN_FIELDS = [
  'header[aria-label="Top bar"] button[title="Open the obsidian session"]',
  `form:has(> input[aria-label="Ask ${STUDIO}"])`,
  '[data-testid="doc-foot-ask"]',
  '[data-testid="ask-dock"]',              // in a document that is almost empty
  '[role="toolbar"] > div:has(+ [data-testid="doc-foot-ask"])',
];

type Rgb = [number, number, number];
const rgb = (colour: string): Rgb => (colour.match(/\d+/g) ?? []).slice(0, 3).map(Number) as Rgb;
const blend = (a: Rgb, b: Rgb, percent: number): Rgb => a.map((value, i) => Math.round((value * percent + b[i]! * (100 - percent)) / 100)) as Rgb;

function contrast(a: Rgb, b: Rgb): number {
  const light = (colour: Rgb): number => {
    const [r, g, bl] = colour.map((value) => {
      const part = value / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    }) as Rgb;
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [low, high] = [light(a), light(b)].sort((x, y) => x - y) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/** Small text has to reach 4.5:1. Quiet text does it with more of its colour, and an accent with some of the text colour. */
const isReadable = (colour: Rgb, ...grounds: Rgb[]): boolean => grounds.every((ground) => contrast(colour, ground) >= 4.5);

function quiet(text: Rgb, grounds: Rgb[], from: number): number {
  let percent = from;
  while (percent < 100 && !isReadable(blend(text, grounds[0]!, percent), ...grounds)) percent += 2;
  return percent;
}

function readableAccent(accent: Rgb, text: Rgb, grounds: Rgb[]): string {
  let percent = 100;
  while (percent > 0 && !isReadable(blend(accent, text, percent), ...grounds)) percent -= 5;
  return `rgb(${blend(accent, text, percent).join(', ')})`;
}

export function pageCss({ base, raised, text, accent }: Palette, hasField: boolean): string {
  const over = (colour: string, percent: number): string => `color-mix(in srgb, ${colour} ${percent}%, transparent)`;
  const grounds = [rgb(base), rgb(raised)];
  const values: Record<string, string> = {
    base, raised, text, accent: readableAccent(rgb(accent), rgb(text), grounds),
    muted: over(text, quiet(rgb(text), grounds, 72)), subtle: over(text, quiet(rgb(text), grounds, 56)), line: over(text, 10), strong: over(text, 20), hover: over(text, 7), soft: over(accent, 18),
  };
  const colours = (all: Record<string, string[]>, prefix = ''): string =>
    Object.entries(all).flatMap(([key, names]) => names.map((name) => `--${prefix}${name}: ${values[key]};`)).join(' ');
  return [
    // Stronger than the rules of the page for its own dark colours.
    `:root:root:root { ${colours(NAMES)} }`,
    `.cds-root.cds-root.cds-root { ${colours(COMMENT_NAMES, 'cds-')} }`,
    // Without this, what is selected turns grey on grey while the person types in the field below.
    `::selection { background-color: ${over(text, 24)}; }`,
    `* { scrollbar-color: ${over(text, 22)} transparent; scrollbar-width: thin; }`,
    ...(hasField ? [`${OWN_FIELDS.join(', ')} { display: none !important; }`] : []),
  ].join('\n');
}

/** The colours of the theme at this place, with everything that shines through put together. */
export function paletteAt(place: HTMLElement): Palette {
  const doc = place.ownerDocument;
  const canvas = doc.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  const probe = doc.createElement('span');
  probe.style.display = 'none';
  place.append(probe);
  const read = (name: string): string => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  };
  const isDark = doc.body.hasClass('theme-dark');
  const mix = (...layers: string[]): string => {
    for (const layer of [isDark ? '#1e1e1e' : '#ffffff', ...layers]) {
      context.fillStyle = layer;
      context.fillRect(0, 0, 1, 1);
    }
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return `rgb(${r}, ${g}, ${b})`;
  };
  const text = read('--text-normal');
  const base = mix(read('--background-primary'));
  const alternative = mix(base, read('--background-primary-alt'));
  // Some themes have one colour for both. Menus still have to stand out from the page.
  const raised = alternative === base ? mix(base, isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.03)') : alternative;
  const palette = { base, raised, text: mix(base, text), accent: mix(base, read('--interactive-accent')) };
  probe.remove();
  return palette;
}

interface Frame { url: string; executeJavaScript(code: string): Promise<unknown> }

/** Gives every part of the page the colours. A part that is just being replaced gets them when it has loaded. */
export function paint(main: { framesInSubtree: Frame[] } | null | undefined, css: string): void {
  for (const frame of main?.framesInSubtree ?? []) {
    if (/^http:\/\/(?:127\.0\.0\.1|[\w-]+\.type\.localhost)[:/]/.test(frame.url)) void frame.executeJavaScript(APPLY(css)).catch(() => {});
  }
}
