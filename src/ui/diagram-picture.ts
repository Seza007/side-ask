/** What gives a drawing its look. In the page it comes from style sheets, which a picture does not have. */
const LOOK = [
  'fill', 'fill-opacity', 'stroke', 'stroke-opacity', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'visibility', 'display',
  'rx', 'ry', 'font-family', 'font-size', 'font-weight', 'font-style', 'letter-spacing', 'text-anchor', 'dominant-baseline', 'marker-start', 'marker-mid', 'marker-end', 'paint-order', 'color',
];
const SCALE = 2;
const MAX_PIXELS = 8000;
const MARGIN = 16;

/** Puts a drawing on the clipboard as a PNG, on the background that it has in the app. */
export async function copyPicture(svg: SVGSVGElement): Promise<void> {
  const win = svg.ownerDocument.defaultView ?? window;
  // The clipboard takes a promise, so that the click still counts when the picture is ready.
  await win.navigator.clipboard.write([new (win as unknown as typeof globalThis).ClipboardItem({ 'image/png': toPng(svg) })]);
}

export async function toPng(svg: SVGSVGElement): Promise<Blob> {
  const doc = svg.ownerDocument;
  const win = doc.defaultView ?? window;
  const copy = svg.cloneNode(true) as SVGSVGElement;
  const from = [svg, ...Array.from(svg.querySelectorAll<SVGElement>('*'))];
  const to = [copy, ...Array.from(copy.querySelectorAll<SVGElement>('*'))];
  from.forEach((el, n) => {
    const style = win.getComputedStyle(el);
    for (const name of LOOK) to[n]!.style.setProperty(name, style.getPropertyValue(name));
  });
  for (const el of Array.from(copy.querySelectorAll('style, script'))) el.remove();

  const box = svg.viewBox.baseVal;
  const rect = svg.getBoundingClientRect();
  const width = box?.width || rect.width;
  const height = box?.height || rect.height;
  const scale = Math.min(SCALE, MAX_PIXELS / (Math.max(width, height) + 2 * MARGIN));
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  copy.setAttribute('width', String(width));
  copy.setAttribute('height', String(height));
  copy.removeAttribute('class');
  copy.style.maxWidth = 'none';
  copy.style.transform = 'none';

  const picture = doc.createElement('img');
  const loaded = new Promise<void>((resolve, reject) => {
    picture.addEventListener('load', () => resolve());
    picture.addEventListener('error', () => reject(new Error('The drawing could not be read as a picture')));
  });
  // Not a blob: address. With one, the canvas may not be read again.
  picture.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
  await loaded;

  const canvas = doc.createElement('canvas');
  canvas.width = Math.ceil((width + 2 * MARGIN) * scale);
  canvas.height = Math.ceil((height + 2 * MARGIN) * scale);
  const context = canvas.getContext('2d')!;
  context.fillStyle = win.getComputedStyle(doc.body).getPropertyValue('--background-primary').trim() || 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(picture, MARGIN * scale, MARGIN * scale, width * scale, height * scale);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The picture is empty'))), 'image/png');
  });
}
