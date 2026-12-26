import { Buffer } from 'node:buffer';

const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const LF = 0x0a;
const CR = 0x0d;

export function createLineSplitter(maxLineBytes?: number): { push(chunk: Buffer): string[]; flush(): string[] } {
  const limit =
    typeof maxLineBytes === 'number' && Number.isFinite(maxLineBytes) && maxLineBytes > 0
      ? Math.max(1, Math.floor(maxLineBytes))
      : DEFAULT_MAX_LINE_BYTES;

  let parts: Buffer[] = [];
  let length = 0;
  let dropping = false;

  const takeLine = (): string => {
    let line = parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0]! : Buffer.concat(parts, length);
    parts = [];
    length = 0;
    if (line.length > 0 && line[line.length - 1] === CR) {
      line = line.subarray(0, line.length - 1);
    }
    return line.toString('utf8');
  };

  const reset = (): void => {
    parts = [];
    length = 0;
    dropping = false;
  };

  const append = (slice: Buffer, out: string[]): void => {
    if (dropping || slice.length === 0) return;
    if (length + slice.length > limit) {
      const room = limit - length;
      if (room > 0) {
        parts.push(Buffer.from(slice.subarray(0, room)));
        length += room;
      }
      out.push(takeLine());
      dropping = true;
      return;
    }
    parts.push(Buffer.from(slice));
    length += slice.length;
  };

  return {
    push(chunk: Buffer): string[] {
      const out: string[] = [];
      if (!chunk || chunk.length === 0) return out;
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(LF, start);
        if (nl === -1) {
          append(chunk.subarray(start), out);
          break;
        }
        const segment = chunk.subarray(start, nl);
        if (dropping) {
          reset();
        } else {
          append(segment, out);
          if (dropping) {
            reset();
          } else {
            out.push(takeLine());
          }
        }
        start = nl + 1;
      }
      return out;
    },

    flush(): string[] {
      const out: string[] = [];
      if (!dropping && length > 0) {
        out.push(takeLine());
      }
      reset();
      return out;
    },
  };
}

export interface SseEvent { event?: string; data: string }

export function createSseDecoder(): { push(chunk: Buffer): SseEvent[]; flush(): SseEvent[] } {
  const splitter = createLineSplitter();
  let eventType: string | undefined;
  let dataLines: string[] = [];

  const dispatch = (out: SseEvent[]): void => {
    if (dataLines.length > 0) {
      const data = dataLines.join('\n');
      if (eventType) out.push({ event: eventType, data });
      else out.push({ data });
    }
    eventType = undefined;
    dataLines = [];
  };

  const processLine = (line: string, out: SseEvent[]): void => {
    if (line === '') {
      dispatch(out);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
    }
    if (field === 'event') {
      eventType = value.length > 0 ? value : undefined;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  return {
    push(chunk: Buffer): SseEvent[] {
      const out: SseEvent[] = [];
      for (const line of splitter.push(chunk)) processLine(line, out);
      return out;
    },
    flush(): SseEvent[] {
      const out: SseEvent[] = [];
      for (const line of splitter.flush()) processLine(line, out);
      dispatch(out);
      return out;
    },
  };
}
