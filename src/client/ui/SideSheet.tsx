import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from './Button';

/** Right-edge sheet on native <dialog>: focus trap, Esc to close, and focus return come from the platform. */
export function SideSheet({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal?.();
    if (!open && dialog.open) dialog.close?.();
  }, [open]);
  return (
    <dialog ref={ref} className="sheet" aria-label={title} onClose={onClose} onClick={(event) => { if (event.target === ref.current) onClose(); }}>
      <div className="sheet-h"><h2>{title}</h2><Button variant="text" size="sm" onClick={onClose}>Close</Button></div>
      <div className="sheet-b">{children}</div>
    </dialog>
  );
}
