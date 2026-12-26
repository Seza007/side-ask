import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type * as C from '../contracts';
import { storedName } from '../core/attachments';
import { newId } from '../core/ids';

/** The pictures and the prompt in the format of the Anthropic API, which the Claude CLI reads too. */
export function anthropicContent(images: C.RequestImage[], prompt: string): object[] {
  return [
    ...images.flatMap(({ label, mime, data }) => [
      { type: 'text', text: `${label}:` },
      { type: 'image', source: { type: 'base64', media_type: mime, data } },
    ]),
    { type: 'text', text: prompt },
  ];
}

/** For CLIs that take paths. The scratch folder is deleted after the turn. In the order of the prompt's "Image 1", "Image 2". */
export function writeImages(images: C.RequestImage[] | undefined, dirs: C.WorkDirs): { path: string }[] {
  return (images ?? []).map(({ mime, data }, n) => {
    const file = path.join(dirs.scratch, `image-${n + 1}${path.extname(storedName({ id: newId(), mime }))}`);
    writeFileSync(file, Buffer.from(data, 'base64'), { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
    return { path: file };
  });
}
