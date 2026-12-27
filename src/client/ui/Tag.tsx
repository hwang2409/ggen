/** HOOK / CLIFFHANGER marks: outlined for the hook, filled for the cliffhanger. Red on ink, red-on-paper inside `.doc`. */
export function Tag({ kind }: { kind: 'hook' | 'cliffhanger' }) {
  return <span className={kind === 'hook' ? 'tag' : 'tag fill'}>{kind}</span>;
}

// Cast chips take the character's wardrobe color; the light one gets ink text.
const castColors = [
  { bg: '#7a2b26', fg: 'var(--paper)' },
  { bg: '#3a3d42', fg: 'var(--paper)' },
  { bg: '#c7b48a', fg: 'var(--ink)' },
  { bg: '#2b3a5c', fg: 'var(--paper)' },
  { bg: '#4f6b5a', fg: 'var(--paper)' },
];

/** Initials chip for a character (`index` picks the wardrobe color) or a location code (`L2`) when index is omitted. */
export function Chip({ label, index, title }: { label: string; index?: number; title?: string }) {
  const color = index === undefined ? undefined : castColors[index % castColors.length];
  return <span className="chip" title={title} style={color && { background: color.bg, color: color.fg }}>{label}</span>;
}

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
