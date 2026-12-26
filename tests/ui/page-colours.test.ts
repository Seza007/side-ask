import { describe, expect, it, vi } from 'vitest';
import { pageCss, paint } from '../../src/ui/page-colours';

const palette = { base: 'rgb(1, 2, 3)', raised: 'rgb(4, 5, 6)', text: 'rgb(7, 8, 9)', accent: 'rgb(10, 11, 12)' };

describe('pageCss', () => {
  it('gives every editor the colours of the theme', () => {
    const css = pageCss(palette, true);
    for (const name of ['--open-artifacts-canvas', '--chrome-stage', '--doc-ground']) expect(css).toContain(`${name}: rgb(1, 2, 3);`);
    expect(css).not.toContain('undefined');
  });

  it('hides the fields of the page only where there is one below it', () => {
    expect(pageCss(palette, true)).toContain('doc-foot-ask');
    expect(pageCss(palette, false)).not.toContain('doc-foot-ask');
  });
});

describe('contrast', () => {
  const shares = (css: string, name: string): number => Number(new RegExp(`--${name}: color-mix\\(in srgb, .+? (\\d+)%`).exec(css)![1]);

  it('gives a light theme more of the text colour, and leaves a dark one as it is', () => {
    const light = pageCss({ base: 'rgb(255, 255, 255)', raised: 'rgb(246, 246, 246)', text: 'rgb(60, 60, 60)', accent: 'rgb(120, 200, 220)' }, true);
    const dark = pageCss({ base: 'rgb(15, 25, 35)', raised: 'rgb(25, 35, 45)', text: 'rgb(225, 235, 240)', accent: 'rgb(120, 200, 220)' }, true);
    expect(shares(light, 'doc-muted')).toBeGreaterThan(60);
    expect(shares(dark, 'doc-muted')).toBe(56);
    expect(light).not.toContain('--doc-link: rgb(120, 200, 220);');
    expect(dark).toContain('--doc-link: rgb(120, 200, 220);');
  });
});

describe('paint', () => {
  const frame = (url: string) => ({ url, executeJavaScript: vi.fn(async () => 0) });

  it('leaves the content of an artifact and everything else alone', () => {
    const own = [frame('http://127.0.0.1:4801/a/art_1'), frame('http://slides.type.localhost:4801/slides/x/')];
    const others = [frame('http://art_1.frame.localhost:4801/_f/1/'), frame('about:srcdoc'), frame('https://example.com/?u=http://127.0.0.1/')];
    paint({ framesInSubtree: [...own, ...others] }, 'a {}');
    for (const one of own) expect(one.executeJavaScript).toHaveBeenCalledOnce();
    for (const one of others) expect(one.executeJavaScript).not.toHaveBeenCalled();
  });

  it('survives a page that is gone', () => { expect(() => paint(undefined, '')).not.toThrow(); });
});
