import type * as C from '../contracts';

export type Move = (path: string) => string;

/** For a note or a folder that is renamed: where a path is afterwards. */
export function renaming(from: string, to: string): Move {
  const folder = from.endsWith('/') ? from : `${from}/`;
  return (path) => {
    if (path === from) return to;
    return from !== '' && path.startsWith(folder) ? to + path.slice(from.length) : path;
  };
}

/** True if something changed. */
export function moveRefs(refs: { docPath: string }[] | undefined, move: Move): boolean {
  let isChanged = false;
  for (const ref of refs ?? []) {
    const path = move(ref.docPath);
    isChanged ||= path !== ref.docPath;
    ref.docPath = path;
  }
  return isChanged;
}

/** What the messages say about other notes. The note of the thread itself stays. True if something changed. */
export function moveLinks({ messages }: C.Thread, move: Move): boolean {
  let isChanged = false;
  for (const { quotes = [], sources = [], citations = [] } of messages) {
    for (const source of [...sources, ...citations.flatMap(({ source: cited }) => cited ?? [])]) {
      if (source.kind !== 'note') continue;
      const ref = move(source.ref);
      isChanged ||= ref !== source.ref;
      source.ref = ref;
    }
    if (moveRefs([...quotes, ...citations], move)) isChanged = true;
  }
  return isChanged;
}
