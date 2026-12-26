/** The look of a deck: a stylesheet that works for every model, in colours and typefaces that the model chooses. */

export interface Look {
  background: string; surface: string; ink: string; muted: string; accent: string; second: string;
  heading: string; text: string;
}

export const DEFAULT_LOOK: Look = {
  background: '#0f1c26', surface: '#18303e', ink: '#eef5f7', muted: '#a9c0ca', accent: '#5fd0c5', second: '#f0b45c',
  heading: 'Space Grotesk', text: 'Inter',
};

/** Google Fonts that have the weights 400 to 700. Any other name is replaced. */
export const FONTS = [
  'Inter', 'Space Grotesk', 'DM Sans', 'IBM Plex Sans', 'Public Sans', 'Nunito Sans', 'Rubik', 'Nunito', 'Quicksand', 'Fredoka', 'Work Sans', 'Manrope', 'Sora', 'Outfit',
  'EB Garamond', 'Libre Baskerville', 'Source Serif 4', 'Fraunces', 'Lora', 'Playfair Display', 'Newsreader', 'Crimson Pro', 'Bitter', 'Domine', 'JetBrains Mono', 'Fira Code',
] as const;

const SERIF = /Garamond|Baskerville|Serif|Fraunces|Lora|Playfair|Newsreader|Crimson|Bitter|Domine/;
const MONO = /Mono|Code/;

export const LOOK_KEYS = ['background', 'surface', 'ink', 'muted', 'accent', 'second'] as const;

export function parseLook(values: ReadonlyMap<string, string>): Look {
  const look = { ...DEFAULT_LOOK };
  let given = 0;
  for (const key of LOOK_KEYS) {
    const hex = /#[0-9a-f]{6}\b|#[0-9a-f]{3}\b/i.exec(values.get(key) ?? '')?.[0];
    if (!hex) continue;
    look[key] = long(hex);
    given++;
  }
  // A few colours of one palette among those of another would not go together.
  if (given < LOOK_KEYS.length && given > 0) {
    const isDark = luminance(look.background) < 0.2;
    if (!values.has('ink')) look.ink = isDark ? '#f1f4f6' : '#17212b';
    if (!values.has('surface')) look.surface = mix(look.background, look.ink, 0.08);
    if (!values.has('muted')) look.muted = mix(look.ink, look.background, 0.3);
    if (!values.has('second')) look.second = look.accent;
  }
  const readable = luminance(look.background) < 0.2 ? '#f4f6f8' : '#15202a';
  if (contrast(look.ink, look.background) < 7) look.ink = readable;
  if (contrast(look.muted, look.background) < 4.5 || contrast(look.muted, look.surface) < 4.5) look.muted = mix(look.ink, look.background, 0.2);
  if (contrast(look.ink, look.surface) < 7) look.surface = mix(look.background, look.ink, 0.08);
  for (const key of ['accent', 'second'] as const) {
    for (let n = 0; n < 8 && contrast(look[key], look.background) < 3.2; n++) look[key] = mix(look[key], look.ink, 0.15);
  }
  for (const key of ['heading', 'text'] as const) {
    const wanted = values.get(key)?.toLowerCase().replace(/["']/g, '').trim();
    look[key] = FONTS.find((font) => font.toLowerCase() === wanted) ?? look[key];
  }
  return look;
}

/** As the index of a deck declares its typefaces. */
export function facesOf({ heading, text }: Look): Record<string, { family: string; href: string }> {
  return Object.fromEntries([...new Set([heading, text])].map((family) => [family.toLowerCase().replaceAll(' ', '-'), {
    family, href: `https://fonts.googleapis.com/css2?family=${family.replaceAll(' ', '+')}:wght@400;500;600;700&display=swap`,
  }]));
}

const stack = (font: string): string => `'${font}', ${MONO.test(font) ? "'Courier New', monospace" : SERIF.test(font) ? 'Georgia, serif' : 'Arial, sans-serif'}`;

export const EXTRA_MARK = '/* ---- rules of this deck ---- */';

export function deckCss(look: Look, extra = ''): string {
  const line = mix(look.surface, look.ink, 0.14);
  return `:root {
  --background: ${look.background}; --surface: ${look.surface}; --ink: ${look.ink}; --muted: ${look.muted};
  --accent: ${look.accent}; --second: ${look.second}; --line: ${line}; --on-accent: ${textOn(look.accent)};
}
section { background: var(--background); color: var(--ink); font-family: ${stack(look.text)}; font-size: 32px; line-height: 1.4; padding: 104px 128px 112px; display: flex; flex-direction: column; gap: 44px; }
h1, h2, h3 { font-family: ${stack(look.heading)}; font-weight: 600; line-height: 1.12; letter-spacing: -0.01em; }
h1 { font-size: 112px; }
h2 { font-size: 64px; }
h3 { font-size: 38px; }
p, li { font-size: 32px; }
ul, ol { display: flex; flex-direction: column; gap: 20px; }
li::marker { color: var(--accent); }
.kicker { font-size: 26px; font-weight: 600; color: var(--accent); letter-spacing: 0.04em; }
.lead { font-size: 42px; line-height: 1.35; color: var(--muted); }
.muted { color: var(--muted); }
.small { font-size: 26px; color: var(--muted); }
.accent { color: var(--accent); }
.second { color: var(--second); }
.big { font-family: ${stack(look.heading)}; font-size: 168px; font-weight: 700; line-height: 1; color: var(--accent); }
.cover { justify-content: end; gap: 32px; }
.cover h1 { font-size: 136px; }
.statement { justify-content: center; }
.statement h2 { font-size: 92px; }
.invert { background: var(--accent); color: var(--on-accent); }
.invert .lead, .invert .muted, .invert .small, .invert .kicker, .invert .accent { color: var(--on-accent); }
.invert .card, .invert .formula, .invert .note { color: var(--ink); }
.invert .card .lead, .invert .card .muted, .invert .card .small, .invert .note .muted { color: var(--muted); }
.invert .card .accent, .invert .card .kicker, .invert .note .accent { color: var(--accent); }
.fill { flex: 1; }
.middle { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 32px; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 56px; }
.cols-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 40px; }
.cols-4 { display: grid; grid-template-columns: 1fr 1fr 1fr 1fr; gap: 32px; }
.cols.middle, .cols-3.middle, .cols-4.middle { align-items: center; }
.wide-left { grid-template-columns: 3fr 2fr; }
.wide-right { grid-template-columns: 2fr 3fr; }
.stack { display: flex; flex-direction: column; gap: 24px; }
.row { display: flex; flex-direction: row; align-items: center; gap: 40px; }
.card { display: flex; flex-direction: column; gap: 18px; padding: 40px; background: var(--surface); border: 1px solid var(--line); border-radius: 20px; }
.card p, .card li { font-size: 30px; }
.formula { font-size: 52px; line-height: 1.5; text-align: center; padding: 44px 48px; background: var(--surface); border: 1px solid var(--line); border-radius: 20px; }
.cols .formula { font-size: 40px; padding: 36px 32px; }
.cols-3 .formula, .cols-4 .formula { font-size: 32px; padding: 28px 20px; }
.note { padding: 28px 36px; background: var(--surface); border-left: 6px solid var(--second); border-radius: 8px; }
table { width: 100%; font-size: 30px; }
th { font-weight: 600; color: var(--muted); text-align: left; }
.source { position: absolute; left: 128px; bottom: 48px; width: 1664px; font-size: 24px; color: var(--muted); }

${EXTRA_MARK}
${extra.trim()}
`;
}

/** Colours that a change sets for the whole deck, made readable together with those that stay. */
export function repairColours(css: string): string {
  const values = new Map<string, string>();
  for (const [, key, value] of css.matchAll(/--([a-z]+)\s*:\s*(#[0-9a-f]{3,6})\b/gi)) values.set(key!, value!);
  if (!LOOK_KEYS.every((key) => values.has(key))) return '';
  const look = parseLook(values);
  return `:root { ${LOOK_KEYS.map((key) => `--${key}: ${look[key]};`).join(' ')} --line: ${mix(look.surface, look.ink, 0.14)}; --on-accent: ${textOn(look.accent)}; }`;
}

/** The rules that a deck has of its own, below those that every deck gets. */
export function extraCss(css: string): string | null {
  const at = css.indexOf(EXTRA_MARK);
  return at < 0 ? null : css.slice(at + EXTRA_MARK.length).trim();
}

const textOn = (hex: string): string => (contrast('#ffffff', hex) > contrast('#10181f', hex) ? '#ffffff' : '#10181f');
const long = (hex: string): string => (hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join('')}` : hex).toLowerCase();
const channels = (hex: string): number[] => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
function mix(a: string, b: string, share: number): string {
  const to = channels(b);
  return `#${channels(a).map((value, n) => Math.round(value + (to[n]! - value) * share).toString(16).padStart(2, '0')).join('')}`;
}
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((value) => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}
