import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { docCopy, pageCopy, placePictures } from '../../src/artifacts/copy';

const PIC = '6b7fa434f92a8b80aab02d9bf1a12e49';

describe('pageCopy', () => {
  const make = async (files: Record<string, string>): Promise<string> => {
    const root = path.join(mkdtempSync(path.join(tmpdir(), 'sa-')), 'art');
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), text);
    }
    return pageCopy(root);
  };

  it('puts pictures, styles and scripts into the page', async () => {
    const html = await make({
      'index.html': '<link rel="stylesheet" href="a.css"><img alt="x" src="images/1.png?v=2"><script src="./app.js" defer></script><script>const t = \'<img src="images/1.png">$&\';</script>',
      'a.css': 'b{}', 'app.js': 'f("$&</script>")', 'images/1.png': 'PNG',
    });
    expect(html).toContain('<style>\nb{}\n</style>');
    expect(html).toContain('<img alt="x" src="data:image/png;base64,UE5H">');
    expect(html).toContain('<script defer>\nf("$&<\\/script>")\n</script>');
    expect(html).toContain('const t = \'<img src="images/1.png">$&\';');
  });

  it('leaves alone what is missing, outside of the artifact or on the web', async () => {
    const page = '<img src="gone.png"><img src="../secret.png"><img src="%2e%2e/secret.png"><img src="/etc/a.png"><img src="https://x.org/a.png"><img src="data:image/png;base64,AA"><a href="images/1.png">x</a>';
    const html = await make({ 'index.html': page, '../secret.png': 'S', 'images/1.png': 'P' });
    expect(html).toBe(page);
  });
});

describe('docCopy', () => {
  it('gives formulas and pictures back as a note has them', () => {
    const { markdown, pictures } = docCopy([{ name: 'Main', markdown: `# T\n\n\`\`\`latex\nx^2\n\`\`\`\n\n![a pole](blob/${PIC})\n\n![gone](/_blob/${'0'.repeat(32)}?w=1)` }]);
    expect(pictures).toEqual([PIC, '0'.repeat(32)]);
    expect(placePictures(markdown, (id, words) => (id === PIC ? `![${words}](<a b.png>)` : null))).toBe('# T\n\n$$\nx^2\n$$\n\n![a pole](<a b.png>)\n\ngone\n');
  });

  it('names the tabs only if there are several', () => {
    expect(docCopy([{ name: 'A', markdown: 'one' }, { name: 'B', markdown: 'two' }]).markdown).toBe('# A\n\none\n\n# B\n\ntwo\n');
  });
});
