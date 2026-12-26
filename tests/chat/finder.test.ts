import { describe, expect, it } from 'vitest';
import { finderCandidates, finderRequest, fits, readLinks } from '../../src/chat/finder';
import type * as C from '../../src/contracts';
import { parseSettings } from '../../src/core/settings';

const sub = (id: string, kind: C.ProviderKind, models: string[], enabled = true): C.Subscription =>
  ({ id, kind, label: id, enabled, env: [], extraArgs: [], models: models.map((m) => ({ id: m, label: m })), manualModels: [] }) as unknown as C.Subscription;
const canSearch = (kind: C.ProviderKind): boolean => kind === 'claude' || kind === 'codex' || kind === 'antigravity';

describe('finderCandidates', () => {
  const settings = (subscriptions: C.Subscription[]): C.PluginSettings => ({ ...parseSettings(null), subscriptions });

  it('asks a small model of the chosen subscription first', () => {
    const found = finderCandidates(settings([sub('a', 'claude', ['opus', 'haiku']), sub('b', 'codex', ['gpt-6-sol', 'gpt-6-luna'])]), { subscriptionId: 'b', modelId: 'gpt-6-sol' }, canSearch);
    expect(found).toEqual([{ subscriptionId: 'b', modelId: 'gpt-6-luna' }, { subscriptionId: 'a', modelId: 'haiku' }]);
  });

  it('goes to another subscription if the chosen one cannot search or is off', () => {
    const found = finderCandidates(settings([sub('cc', 'commandcode', ['deepseek']), sub('off', 'claude', ['haiku'], false), sub('b', 'codex', ['gpt-6-luna'])]), { subscriptionId: 'cc', modelId: 'deepseek' }, canSearch);
    expect(found).toEqual([{ subscriptionId: 'b', modelId: 'gpt-6-luna' }]);
  });

  it('finds nobody without such a subscription', () => {
    expect(finderCandidates(settings([sub('cc', 'commandcode', ['deepseek'])]), undefined, canSearch)).toEqual([]);
  });
});

it('sends what to look for and the name of the note', () => {
  const request = finderRequest('  the   ROC ', 'Week 3', ['https://a.org/x'], { subscriptionId: 'a', modelId: 'm' });
  expect(request.search).toBe(true);
  expect(request.flatPrompt).toBe('Find sources about: the ROC\n\nThe note is called: Week 3\n\nAlready there, so do not name them again:\nhttps://a.org/x');
});

describe('readLinks', () => {
  it('reads one link of each line, in any dress', () => {
    const answer = [
      'https://en.wikipedia.org/wiki/Z-transform_(math) | Z', '- [Notes](https://ocw.mit.edu/a/b.pdf).', '<https://x.org/p?q=1#part>',
      '**https://y.org/page**', 'https://home.org/', 'https://www.known.org/page/', 'http://x.org/p?q=1',
    ].join('\n');
    const links = readLinks(answer, ['https://known.org/page']);
    expect(links[0]).toEqual({ url: 'https://en.wikipedia.org/wiki/Z-transform_(math)', title: 'Z' });
    expect(links.map(({ url }) => url)).toEqual([
      'https://en.wikipedia.org/wiki/Z-transform_(math)', 'https://ocw.mit.edu/a/b.pdf', 'https://x.org/p?q=1', 'https://y.org/page',
    ]);
  });

  it('finds nothing in NONE', () => {
    expect(readLinks('NONE', [])).toEqual([]);
  });
});

it('keeps only pages that speak of what is wanted', () => {
  expect(fits('The region of convergence of the z-transform is a ring.', 'region of convergence z-transform')).toBe(true);
  expect(fits('Accept all cookies to go on.', 'region of convergence z-transform')).toBe(false);
  expect(fits('A filter for your coffee.', 'butterworth filter order')).toBe(false);
  // The words that say what to do need not be on the page.
  expect(fits('The Kaiser window has a parameter beta.', 'practise the Kaiser parameter of the Madras group')).toBe(true);
  expect(fits('Accept all cookies. This group may practise tracking.', 'quiz about how to practise the Kaiser window parameter with ripple, attenuation and transition width sliders')).toBe(false);
});
