// 16 px stroke icons from the design reference; decorative, so hidden from assistive tech.
const icon = (d: string) => function Icon({ className = 'i' }: { className?: string }) {
  return <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d={d} /></svg>;
};

export const CheckIcon = icon('M3 8.5l3 3 7-7');
export const CrossIcon = icon('M4 4l8 8M12 4l-8 8');
export const ChevronDownIcon = icon('M5 6.5l3 3 3-3');
