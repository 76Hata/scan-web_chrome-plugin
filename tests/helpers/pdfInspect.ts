import { inflateSync } from 'node:zlib';

/** One `a b c d e f cm /Name Do` image placement in a page content stream. */
export type PdfImageDraw = {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  name: string;
};

export type PdfPageInfo = { mediaBox: number[]; draws: PdfImageDraw[] };

// A valid 8x8 JPEG: jsPDF reads its header, the pixels are irrelevant to the page geometry.
export const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD0CiiigD//2Q==';

export const TINY_JPEG = Uint8Array.from(atob(TINY_JPEG_BASE64), (char) => char.charCodeAt(0));

function readBytes(blob: Blob): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.readAsArrayBuffer(blob);
  });
}

/** Content stream bytes of an object body, inflated when it is FlateDecode. */
function streamOf(body: Buffer): string {
  const text = body.toString('latin1');
  const header = /stream\r?\n/.exec(text);
  const length = /\/Length (\d+)/.exec(text);
  if (!header || !length) throw new Error('content object without a stream');
  const start = header.index + header[0].length;
  const data = body.subarray(start, start + Number(length[1]));
  return (/\/FlateDecode/.test(text.slice(0, header.index)) ? inflateSync(data) : data).toString(
    'latin1',
  );
}

/**
 * Page boxes and image placements of a PDF written by jsPDF, in page order. Reads the
 * uncompressed object table that jsPDF writes; it is not a general PDF parser.
 */
export async function inspectPdf(blob: Blob): Promise<PdfPageInfo[]> {
  const bytes = await readBytes(blob);
  const text = bytes.toString('latin1');
  const objects = new Map<number, Buffer>();
  for (const match of text.matchAll(/(\d+) 0 obj\s([\s\S]*?)\sendobj/g)) {
    const start = match.index + match[0].length - match[2]!.length - '\nendobj'.length;
    objects.set(Number(match[1]), bytes.subarray(start, start + match[2]!.length));
  }
  const root = [...objects.values()]
    .map((body) => body.toString('latin1'))
    .find((body) => /\/Type \/Pages\b/.test(body));
  const kids = /\/Kids \[([^\]]*)\]/.exec(root ?? '');
  if (!kids) throw new Error('no page tree');
  return [...kids[1]!.matchAll(/(\d+) 0 R/g)].map(([, id]) => {
    const page = objects.get(Number(id))!.toString('latin1');
    const box = /\/MediaBox \[([^\]]*)\]/.exec(page);
    const contents = /\/Contents (\d+) 0 R/.exec(page);
    if (!box || !contents) throw new Error(`page ${id} without MediaBox or Contents`);
    const stream = streamOf(objects.get(Number(contents[1]))!);
    const draws = [
      ...stream.matchAll(
        /([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) cm\s*\/(\S+) Do/g,
      ),
    ].map(([, a, b, c, d, e, f, name]) => ({
      a: Number(a),
      b: Number(b),
      c: Number(c),
      d: Number(d),
      e: Number(e),
      f: Number(f),
      name: name!,
    }));
    return { mediaBox: box[1]!.trim().split(/\s+/).map(Number), draws };
  });
}
