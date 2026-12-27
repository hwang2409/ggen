// 16 px stroke icons from the design reference; decorative, so hidden from assistive tech.
const icon = (d: string) => function Icon({ className = 'i' }: { className?: string }) {
  return <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d={d} /></svg>;
};

export const CheckIcon = icon('M3 8.5l3 3 7-7');
export const CrossIcon = icon('M4 4l8 8M12 4l-8 8');
export const ChevronDownIcon = icon('M5 6.5l3 3 3-3');
export const LockIcon = icon('M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 4 0v2');
export const AlertIcon = icon('M8 2.5l6 11H2zM8 6.5v3.5M8 11.5v.5');
export const ArrowRightIcon = icon('M3 8h10M9 4l4 4-4 4');
