const KILOBYTE = 1024;
const UNITS = ["B", "KB", "MB", "GB"] as const;
const number = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

/** A file size the owner can read: "20 KB", "1,5 MB". */
export function formatSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= KILOBYTE && unit < UNITS.length - 1) {
    value /= KILOBYTE;
    unit += 1;
  }
  return `${number.format(value)} ${UNITS[unit]}`;
}
