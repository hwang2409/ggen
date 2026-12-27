export function deriveProjectTitle(logline: string): string {
  if (logline.length <= 200) return logline;
  const prefix = logline.slice(0, 199);
  const boundary = prefix.lastIndexOf(' ');
  return `${(boundary > 0 ? prefix.slice(0, boundary) : prefix).trim()}…`;
}
