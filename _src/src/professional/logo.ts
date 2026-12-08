export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export const MAX_LOGO_EDGE = 2048;
const PDF_LOGO_EDGE = 480;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const JPEG_FRAMES = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];

export interface ReportLogo {
  png: Uint8Array;
  width: number;
  height: number;
}

function dimensions(width: number, height: number) {
  if (width < 1 || height < 1 || width > MAX_LOGO_EDGE || height > MAX_LOGO_EDGE) {
    throw new Error(`Use a logo no larger than ${MAX_LOGO_EDGE} pixels on either side.`);
  }
  return { width, height };
}

/** Reject unrecognized formats and oversized rasters before calling the browser image decoder. */
export function inspectLogo(buffer: ArrayBuffer) {
  if (buffer.byteLength > MAX_LOGO_BYTES) throw new Error("Use a logo no larger than 2 MB.");
  const b = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (b.length >= 33 && PNG_SIGNATURE.every((byte, i) => byte === b[i]) &&
      view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452) {
    return { type: "image/png", ...dimensions(view.getUint32(16), view.getUint32(20)) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let cursor = 2; cursor + 3 < b.length;) {
      if (b[cursor++] !== 0xff) break;
      while (b[cursor] === 0xff) cursor++;
      const marker = b[cursor++];
      if (marker === undefined || marker === 0xda || marker === 0xd9 || cursor + 2 > b.length) break;
      const length = view.getUint16(cursor);
      if (length < 2 || cursor + length > b.length) break;
      if (JPEG_FRAMES.includes(marker) && length >= 8) {
        return { type: "image/jpeg", ...dimensions(view.getUint16(cursor + 5), view.getUint16(cursor + 3)) };
      }
      cursor += length;
    }
  }
  throw new Error("Choose a valid PNG or JPEG logo.");
}

export async function prepareLogo(file: File): Promise<ReportLogo> {
  if (file.size > MAX_LOGO_BYTES) throw new Error("Use a logo no larger than 2 MB.");
  const buffer = await file.arrayBuffer();
  const { type } = inspectLogo(buffer);
  // Read only pixels. Do not retain the original file, image metadata or any URL.
  const image = await createImageBitmap(new Blob([buffer], { type })).catch(() => {
    throw new Error("This logo could not be decoded. Choose a valid PNG or JPEG.");
  });
  try {
    dimensions(image.width, image.height);
    const scale = Math.min(1, PDF_LOGO_EDGE / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Logo processing is unavailable in this browser.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("This logo could not be prepared.")), "image/png");
    });
    return { png: new Uint8Array(await png.arrayBuffer()), width: canvas.width, height: canvas.height };
  } finally {
    image.close();
  }
}
