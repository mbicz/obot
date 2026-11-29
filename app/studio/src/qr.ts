import qrcode from "qrcode-generator";

/**
 * QR rendering for the pairing link. The encoder runs locally; the link never
 * leaves the machine to be turned into an image.
 */
export interface QrMatrix {
  size: number;
  dark(row: number, col: number): boolean;
}

function encode(text: string) {
  const qr = qrcode(0, "L");
  qr.addData(text, "Byte");
  qr.make();
  return qr;
}

export function qrMatrix(text: string): QrMatrix {
  const qr = encode(text);
  return { size: qr.getModuleCount(), dark: (row, col) => qr.isDark(row, col) };
}

export function qrSvg(text: string, options: { cellSize?: number; margin?: number } = {}): string {
  return encode(text).createSvgTag({
    cellSize: options.cellSize ?? 4,
    margin: options.margin ?? 4,
    scalable: true,
  });
}
