import { loadMermaid } from 'obsidian';
import { dressDiagram, fenced, fences, repairDiagram } from '../core/diagram';

/** Either the source as it is drawn, or why it cannot be. */
export type Drawable = { source: string; problem?: undefined } | { source?: undefined; problem: string };

const KEPT = 100;
const known = new Map<string, Promise<Drawable>>();

/** Dresses a diagram, and repairs it if it cannot be drawn as it is. Obsidian's own parser has the last word. */
export function drawable(source: string): Promise<Drawable> {
  const before = known.get(source);
  if (before) return before;
  const result = check(source);
  known.set(source, result);
  // Not kept if the parser itself could not be loaded.
  result.catch(() => known.delete(source));
  if (known.size > KEPT) known.delete(known.keys().next().value!);
  return result;
}

async function check(source: string): Promise<Drawable> {
  const mermaid = await loadMermaid() as { parse(text: string): Promise<unknown> };
  let problem: string | null = null;
  for (const candidate of [dressDiagram(source), dressDiagram(repairDiagram(source))]) {
    try {
      await mermaid.parse(candidate);
      return { source: candidate };
    } catch (e) {
      problem ??= e instanceof Error ? e.message : String(e);
    }
  }
  return { problem: problem ?? 'Unknown mistake' };
}

/** An answer for a note, with its diagrams as they were shown. What cannot be drawn stays as it is. */
export async function withDrawable(md: string): Promise<string> {
  let out = md;
  for (const { info, body, prefix, from, to } of fences(md).reverse()) {
    if (info !== 'mermaid') continue;
    const { source } = await drawable(body).catch((): Drawable => ({ problem: '' }));
    if (source !== undefined) out = out.slice(0, from) + fenced(source, prefix) + out.slice(to);
  }
  return out;
}
