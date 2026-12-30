import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Button } from './Button';

/** Right-edge sheet on native <dialog>: focus trap, Esc to close, and focus return come from the platform. */
export function SideSheet({ open, title, onClose, children, initialFocus, busy = false }: { open: boolean; title: string; onClose: () => void; children: ReactNode; initialFocus?: RefObject<HTMLElement | null>; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal?.();
    if (!open && dialog.open) dialog.close?.();
    if (open) initialFocus?.current?.focus();
  }, [open, initialFocus]);
  return (
    <dialog ref={ref} className="sheet" aria-label={title} onClose={onClose} onCancel={(event) => { if (busy) event.preventDefault(); }} onClick={(event) => { if (event.target === ref.current && !busy) onClose(); }}>
      <div className="sheet-h"><h2>{title}</h2><Button variant="text" size="sm" disabled={busy} onClick={onClose}>Close</Button></div>
      <div className="sheet-b">{children}</div>
    </dialog>
  );
}
