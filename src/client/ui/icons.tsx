// 16 px stroke icons from the design reference; decorative, so hidden from assistive tech.
const icon = (d: string) => function Icon({ className = 'i' }: { className?: string }) {
  return <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d={d} /></svg>;
};

export const CheckIcon = icon('M3 8.5l3 3 7-7');
export const CrossIcon = icon('M4 4l8 8M12 4l-8 8');
export const ChevronDownIcon = icon('M5 6.5l3 3 3-3');
export const LockIcon = icon('M3.5 7.5h9v6h-9zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5');
export const AlertIcon = icon('M8 2l6.5 11.5h-13zM8 6.5v3.2M8 11.4v.2');
export const RefreshIcon = icon('M13 5.5A5.5 5.5 0 1 0 13.5 9M13.5 2.5v3h-3');
export const PlayIcon = icon('M5 3.2v9.6L12.6 8z');
export const PauseIcon = icon('M5.5 3.5v9M10.5 3.5v9');
export const CaptionsIcon = icon('M1.75 3.25h12.5v9.5H1.75zM7 6.6a1.8 1.8 0 1 0 0 2.8M11.5 6.6a1.8 1.8 0 1 0 0 2.8');
export const DownloadIcon = icon('M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10');
export const ArrowRightIcon = icon('M3 8h10M9 4l4 4-4 4');
export const SpeakerIcon = icon('M2.5 6h2.5l3.5-3v10L5 10H2.5z');
