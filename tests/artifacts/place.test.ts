import { describe, expect, it } from 'vitest';
import { docPlace, slidePlace } from '../../src/artifacts/place';

describe('slidePlace', () => {
  it('names the slide and its title when nothing is selected', () => {
    const place = slidePlace({
      context: {
        mode: 'edit',
        slideId: 'cover',
        slideIndex: 1,
        slideCount: 6,
        selected: [],
        slideTitle: 'The core idea',
      },
    });
    expect(place).toEqual({
      label: 'Slide 1: The core idea',
      context: 'Slide 1 of 6, id "cover", title "The core idea".',
    });
  });

  it('names what is selected on the slide', () => {
    const place = slidePlace({
      context: {
        mode: 'edit',
        slideId: 'cover',
        slideIndex: 1,
        slideCount: 6,
        selected: ['el-3'],
        selection: [{ id: 'el-3', kind: 'text', label: 'Maximally flat' }],
        slideTitle: 'The core idea',
      },
    });
    expect(place).toEqual({
      label: 'Slide 1: “Maximally flat”',
      context: 'Slide 1 of 6, id "cover", title "The core idea". Selected on it: text "Maximally flat" (id el-3).',
    });
  });

  it('keeps the slide label within 60 characters', () => {
    const long = 'A very long slide selection label that goes well beyond sixty characters in length';
    const place = slidePlace({
      context: {
        slideId: 's4',
        slideIndex: 4,
        slideCount: 10,
        selected: ['el-1'],
        selection: [{ id: 'el-1', kind: 'text', label: long }],
        slideTitle: long,
      },
    });
    expect(place).not.toBeNull();
    expect(place!.label.length).toBeLessThanOrEqual(60);
    expect(place!.label).toMatch(/^Slide 4: “.*…”$/);
  });

  it('returns null when there is no slide index', () => {
    expect(slidePlace(null)).toBeNull();
    expect(slidePlace({ context: { mode: 'edit' } })).toBeNull();
  });
});

describe('docPlace', () => {
  const files = [{ id: 'tab-1', name: 'Notes' }];
  const xml = [
    "<doc rev='18' complete='1'>",
    "<paragraph id='a.1' heading='1'><t id='a.2'>1. Introduction</t></paragraph>",
    "<paragraph id='a.3'><t id='a.4'>N is the order of the filter.</t></paragraph>",
    "<paragraph id='a.5' heading='2'><t id='a.6'>2. The magnitude response</t></paragraph>",
    "<list id='a.7' kind='bullet'><listItem id='a.8'><paragraph id='a.9'><t id='a.10'>&#937; &lt; &#x3A9;_c &amp; &quot;flat&quot; &#39;ok&#39;</t><br/><t id='a.11'>Second line.</t></paragraph></listItem></list>",
    "<codeBlock id='a.12'><t id='a.13'>return x + 1;</t></codeBlock>",
    '</doc>',
  ].join('\n');

  it('extracts a partial selection inside one block with decoded entities', () => {
    const place = docPlace({ context: { tab: 'tab-1', selected: ['a.3'], range: 'a.3:2-29' } }, files, xml);
    expect(place).toEqual({
      label: '“is the order of the filter.”',
      context: 'Tab "Notes". The person has selected this text there:\nis the order of the filter.',
    });
  });

  it('extracts a selection spanning several blocks and decodes entities and line breaks', () => {
    const place = docPlace(
      { context: { tab: 'tab-1', selected: ['a.9', 'a.12'], from: 'a.9:0', to: 'a.12:8' } },
      files,
      xml,
    );
    expect(place).not.toBeNull();
    expect(place!.label.length).toBeLessThanOrEqual(60);
    expect(place!.context).toBe(
      'Tab "Notes". The person has selected this text there:\nΩ < Ω_c & "flat" \'ok\'\nSecond line.\nreturn x',
    );
  });

  it('limits selected context text to 4000 characters and label to 60 characters', () => {
    const huge = 'x'.repeat(5000);
    const bigXml = `<doc><paragraph id='p1'><t id='t1'>${huge}</t></paragraph></doc>`;
    const place = docPlace({ context: { tab: 'tab-1', selected: ['p1'], range: 'p1:0-5000' } }, files, bigXml);
    expect(place).not.toBeNull();
    expect(place!.label.length).toBeLessThanOrEqual(60);
    expect(place!.label).toMatch(/^“.*…”$/);
    const selectedText = place!.context.split(':\n')[1]!;
    expect(selectedText.length).toBe(4000);
  });

  it('names the nearest heading at or before a caret, and caps the paragraph snippet at 300 characters', () => {
    const longPara = 'w'.repeat(400);
    const caretXml = [
      "<doc>",
      "<paragraph id='h1' heading='2'><t>2. The magnitude response</t></paragraph>",
      `<paragraph id='p1'><t>${longPara}</t></paragraph>`,
      "</doc>",
    ].join('\n');
    const place = docPlace({ context: { tab: 'tab-1', selected: ['p1'] } }, files, caretXml);
    expect(place).toEqual({
      label: 'Under “2. The magnitude response”',
      context: `Tab "Notes". The person is at this paragraph: ${'w'.repeat(300)}`,
    });
  });

  it('falls back to the tab name for a caret with no prior heading', () => {
    const noHeadingXml = "<doc><paragraph id='p1'><t>Just text.</t></paragraph></doc>";
    const place = docPlace({ context: { tab: 'tab-1', selected: ['p1'] } }, files, noHeadingXml);
    expect(place).toEqual({
      label: 'Notes',
      context: 'Tab "Notes". The person is at this paragraph: Just text.',
    });
  });

  it('returns null when nothing is selected on a single-tab doc, or names the tab when there are several', () => {
    expect(docPlace({ context: { tab: 'tab-1', selected: [] } }, files, xml)).toBeNull();

    const multi = [
      { id: 'tab-1', name: 'Notes' },
      { id: 'tab-2', name: 'Summary of derivations with an exceedingly long tab title that must be clamped' },
    ];
    const place = docPlace({ context: { tab: 'tab-2', selected: [] } }, multi, xml);
    expect(place).not.toBeNull();
    expect(place!.label.length).toBeLessThanOrEqual(60);
    expect(place!.label).toMatch(/…$/);
    expect(place!.context).toBe(`Tab "${multi[1]!.name}".`);
  });
});
