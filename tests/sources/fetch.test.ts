import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchPage, isPrivateAddress, toUrl } from '../../src/sources/fetch';

describe('toUrl', () => {
  it('takes a link as it is typed', () => {
    expect(toUrl(' https://a.org/x#y ')).toBe('https://a.org/x');
    expect(toUrl('en.wikipedia.org/wiki/DTFT')).toBe('https://en.wikipedia.org/wiki/DTFT');
    expect(toUrl('localhost:8080/a')).toBe('https://localhost:8080/a');
  });

  it('refuses everything else', () => {
    for (const text of ['', 'convolution theorem', 'convolution', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@a.org/', 'ftp://a.org/x']) expect(toUrl(text)).toBeNull();
  });
});

it('knows the addresses that are not on the Internet', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.20.0.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '::1', '::', 'fe80::1%eth0', 'fd00::1', '::ffff:10.0.0.1', '[::1]', '::ffff:8.8.8.8', 'nonsense']) expect(isPrivateAddress(a)).toBe(true);
  for (const a of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) expect(isPrivateAddress(a)).toBe(false);
});

describe('fetchPage', () => {
  let server: http.Server;
  let base = '';
  let hits: string[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === '/go') res.writeHead(302, { location: '/page' }).end();
      else if (req.url === '/loop') res.writeHead(302, { location: '/loop' }).end();
      else if (req.url === '/inside') res.writeHead(302, { location: `http://127.0.0.2:${(server.address() as AddressInfo).port}/page` }).end();
      else if (req.url === '/file') res.writeHead(302, { location: 'file:///etc/passwd' }).end();
      else if (req.url === '/page') res.writeHead(200, { 'content-type': 'text/html; charset="ISO-8859-1"', 'content-encoding': 'gzip' }).end(gzipSync('<p>hello'));
      else if (req.url === '/bomb') res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(61 * 1024 * 1024)));
      else if (req.url === '/slow') return;
      else res.writeHead(req.url === '/no' ? 403 : 404).end();
    });
    await new Promise<void>((resolve) => { server.listen(0, '0.0.0.0', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  const signal = new AbortController().signal;
  const mine = { signal, allowPrivate: true };

  it('follows, unpacks and tells what it is', async () => {
    const page = await fetchPage(`${base}/go`, mine);
    expect(page).toMatchObject({ url: `${base}/page`, mime: 'text/html', charset: 'ISO-8859-1' });
    expect(new TextDecoder().decode(page.bytes)).toBe('<p>hello');
  });

  it('never reaches this computer for a link that a model found', async () => {
    hits = [];
    const found = { signal, allowPrivate: false };
    await expect(fetchPage(`${base}/page`, found)).rejects.toThrow('your own network');
    await expect(fetchPage(base.replace('127.0.0.1', 'localhost'), found)).rejects.toThrow('your own network');
    await expect(fetchPage(base.replace('127.0.0.1', '[::ffff:127.0.0.1]'), found)).rejects.toThrow('your own network');
    await expect(fetchPage(base.replace('127.0.0.1', '2130706433'), found)).rejects.toThrow('your own network');
    expect(hits).toEqual([]);
  });

  it('is not led to another machine of the network by a page of the user', async () => {
    await expect(fetchPage(`${base}/inside`, mine)).rejects.toThrow('your own network');
    await expect(fetchPage(`${base}/file`, mine)).rejects.toThrow('not a web page');
  });

  it('says what went wrong', async () => {
    await expect(fetchPage(`${base}/no`, mine)).rejects.toThrow('does not let programs read');
    await expect(fetchPage(`${base}/x`, mine)).rejects.toThrow('no such page');
    await expect(fetchPage(`${base}/loop`, mine)).rejects.toThrow('without an end');
    await expect(fetchPage(`${base}/bomb`, mine)).rejects.toThrow('larger than 60 MB');
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    await expect(fetchPage(`${base}/slow`, { signal: abort.signal, allowPrivate: true })).rejects.toThrow('Stopped.');
  });
});
