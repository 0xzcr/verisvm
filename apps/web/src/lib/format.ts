export const LAMPORTS_PER_SOL = 1_000_000_000;

export function sol(lamports: bigint | string | number | null | undefined, digits = 4): string {
  if (lamports == null) return '—';
  const n = Number(BigInt(lamports)) / LAMPORTS_PER_SOL;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

export function short(value: string | null | undefined, head = 4, tail = 4): string {
  if (!value) return '—';
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function shortHash(hex: string | null | undefined): string {
  if (!hex) return '—';
  const h = hex.startsWith('0x') ? hex : '0x' + hex;
  return `${h.slice(0, 8)}…${h.slice(-6)}`;
}

export function ms(value: number | null | undefined): string {
  if (value == null) return '—';
  if (value < 1) return `${value.toFixed(2)} ms`;
  if (value < 10) return `${value.toFixed(1)} ms`;
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

export function num(value: number | bigint | null | undefined): string {
  if (value == null) return '—';
  return Number(value).toLocaleString('en-US');
}

export function timeAgo(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

export function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-US', { hour12: false });
}
