import { lookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { Transform, pipeline } from 'node:stream';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

/** Reads a page of the web. It sends no cookies, runs nothing, and never reaches into the home network by a link that a model found. */

const MAX_BYTES = 60 * 1024 * 1024;
const TIMEOUT_MS = 40_000;
const MAX_REDIRECTS = 6;
/** Says that this is a program, as Wikipedia and others want it, and nothing about the user. */
const USER_AGENT = 'ObsidianSourceReader/1.0';

/** Its message is for the user. */
export class FetchError extends Error {}

export interface Page { url: string; mime: string; charset?: string; bytes: Uint8Array }
export interface FetchOptions {
  signal: AbortSignal;
  /** Only for a link that the user gave: their own machines may be what they mean. */
  allowPrivate: boolean;
}

const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');

/** True for this computer, the home network, and everything else that is not the public Internet. */
export function isPrivateAddress(address: string): boolean {
  const plain = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = isIP(plain);
  // An IPv4 address in the clothes of IPv6 is not what an honest name leads to.
  return family === 0 || /^::ffff:/i.test(plain) || PRIVATE.check(plain, family === 6 ? 'ipv6' : 'ipv4');
}

/** A link as the user may type it. Null if it is not one. */
export function toUrl(text: string): string | null {
  const typed = text.trim();
  if (!typed || /\s/.test(typed)) return null;
  const isBare = !/^[a-z][a-z0-9+.-]*:/i.test(typed) || /^(?:localhost|[\w.-]+\.[a-z]{2,}):\d+/i.test(typed);
  // "a.b" could also be a word of a search, so a bare one needs a known look.
  if (isBare && !/^(?:localhost(?::\d+)?|(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?)(?:[/?#]|$)/i.test(typed)) return null;
  try {
    const url = new URL(isBare ? `https://${typed}` : typed);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export async function fetchPage(link: string, o: FetchOptions): Promise<Page> {
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const first = new URL(link);
  let url = first;
  try {
    for (let n = 0; n <= MAX_REDIRECTS; n++) {
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FetchError('The link leads to something that is not a web page.');
      // A public page has no business to send Side-Ask to the home network.
      const found = await get(url, o.allowPrivate && url.hostname === first.hostname, signal);
      if (!('to' in found)) return found;
      url = new URL(found.to, url);
    }
  } catch (e) {
    if (e instanceof FetchError) throw e;
    if (o.signal.aborted) throw new FetchError('Stopped.');
    if (signal.aborted) throw new FetchError(`${first.hostname} did not answer in time.`);
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') throw new FetchError(`${url.hostname} was not found. Check the link and your connection.`);
    console.error('Side-Ask: could not read a page', e);
    throw new FetchError(`${url.hostname} could not be reached.`);
  }
  throw new FetchError('The link leads from one page to the next without an end.');
}

function get(url: URL, allowPrivate: boolean, signal: AbortSignal): Promise<Page | { to: string }> {
  const host = url.hostname;
  const refused = (): FetchError => new FetchError(`${host} is on this computer or in your own network, so Side-Ask does not open it.`);
  if (!allowPrivate && isIP(host.replace(/^\[|\]$/g, '')) && isPrivateAddress(host)) return Promise.reject(refused());
  // Checked where the connection is made, so that a name cannot mean another address a moment later.
  const guarded: LookupFunction = (name, options, callback) => {
    lookup(name, { ...options, all: true }, (error, found: LookupAddress[]) => {
      if (error) return callback(error, '', 4);
      const usable = allowPrivate ? found : found.filter(({ address }) => !isPrivateAddress(address));
      if (usable.length === 0) return callback(refused(), '', 4);
      if (options.all) return callback(null, usable);
      return callback(null, usable[0]!.address, usable[0]!.family);
    });
  };
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      signal, lookup: guarded, agent: false,
      headers: {
        'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.5',
        'accept-language': 'en,*;q=0.5', 'accept-encoding': 'gzip, deflate, br',
      },
    }, (response) => {
      const { statusCode = 0, headers } = response;
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        response.resume();
        resolve({ to: headers.location });
        return;
      }
      if (statusCode < 200 || statusCode >= 300) {
        response.resume();
        reject(new FetchError(statusCode === 404 || statusCode === 410 ? `${host} has no such page.`
          : statusCode === 401 || statusCode === 403 || statusCode === 429 ? `${host} does not let programs read this page (${statusCode}). Save it as a PDF and add the file instead.`
            : `${host} answered with an error (${statusCode}).`));
        return;
      }
      const [mime = '', ...parameters] = (headers['content-type'] ?? '').split(';').map((part) => part.trim());
      const charset = parameters.map((part) => /^charset="?([\w-]+)/i.exec(part)?.[1]).find(Boolean);
      read(response, headers['content-encoding']).then(
        (bytes) => resolve({ url: url.href, mime: mime.toLowerCase(), ...(charset && { charset }), bytes }), reject);
    });
    request.on('error', reject);
    request.end();
  });
}

function read(response: Readable, encoding = ''): Promise<Uint8Array> {
  const unpack = { gzip: createGunzip, 'x-gzip': createGunzip, br: createBrotliDecompress, deflate: createInflate }[encoding.trim().toLowerCase()];
  const chunks: Buffer[] = [];
  let size = 0;
  // Counted after unpacking: a small answer can hold a huge page.
  const collect = new Transform({
    transform(chunk: Buffer, _, done) {
      size += chunk.length;
      if (size > MAX_BYTES) return done(new FetchError(`The page is larger than ${MAX_BYTES / 1024 / 1024} MB.`));
      chunks.push(chunk);
      return done();
    },
  });
  return new Promise((resolve, reject) => {
    const end = (error: Error | null): void => (error ? reject(error) : resolve(new Uint8Array(Buffer.concat(chunks))));
    collect.resume();
    if (unpack) pipeline(response, unpack(), collect, end);
    else pipeline(response, collect, end);
  });
}
