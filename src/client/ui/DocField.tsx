import { useLayoutEffect, useRef, type TextareaHTMLAttributes } from 'react';
import { CrossIcon } from './icons';

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> & {
  id: string;
  /** Accessible name; shown only when `showLabel` (doc text reads as text until hovered). */
  label: string;
  showLabel?: boolean;
  /** Shorter visible label when the accessible name needs context ("subtitle" for "Shot 04 subtitle"). */
  caption?: string;
  value: string;
  onValue: (value: string) => void;
  error?: string;
  look?: 'body' | 'lede' | 'line' | 'title' | 'heading' | 'mono' | 'small';
  /** Right of the label, e.g. a character counter. */
  aside?: string;
};

/** Editable text on a paper document: looks like text until hover or focus, grows with its content. */
// browsers without `field-sizing` (Firefox, older Safari) get the height set from the content instead
const sizesItself = typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content');

export function DocField({ id, label, caption, showLabel = Boolean(caption), value, onValue, error, look = 'body', aside, className, ...rest }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (sizesItself || !el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return (
    <div className={['dfield-wrap', className].filter(Boolean).join(' ')}>
      {(showLabel || aside) && (
        <label htmlFor={id} className={showLabel ? 'dfield-label' : 'dfield-label justify-end'}>
          {showLabel && <span>{caption ?? label}</span>}{aside && <span className={error ? 'num text-red-on-paper' : 'num'}>{aside}</span>}
        </label>
      )}
      <textarea ref={ref} id={id} rows={1} className={`dfield ${look}`} value={value} onChange={(e) => onValue(e.target.value)}
        aria-label={showLabel && !caption ? undefined : label} aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-error` : undefined} {...rest} />
      {error && <div id={`${id}-error`} className="derr"><CrossIcon /><span>{error}</span></div>}
    </div>
  );
}
