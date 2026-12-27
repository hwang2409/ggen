import type { ButtonHTMLAttributes } from 'react';

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'text';
  size?: 'md' | 'sm';
  /** Price or mode shown inside the label, e.g. "$0 · mock". Estimates live in the action, never beside it. */
  estimate?: string;
  /** Disables the button and shows an inline spinner (for waits under ~2 s). */
  busy?: boolean;
};

export function Button({ variant = 'secondary', size = 'md', estimate, busy = false, className, children, disabled, type = 'button', ...rest }: Props) {
  return (
    <button type={type} className={['btn', variant, size === 'sm' && 'sm', className].filter(Boolean).join(' ')} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {busy && <span className="spin" aria-hidden="true" />}
      {children}
      {estimate && <span className="est">{estimate}</span>}
    </button>
  );
}
