import { useId, type ReactNode } from 'react';
import { CrossIcon } from './icons';

export type ControlProps = { id: string; 'aria-invalid': boolean; 'aria-describedby'?: string };

type Props = {
  label: string;
  /** Right side of the label row: "optional", a word count. */
  aside?: ReactNode;
  help?: ReactNode;
  /** Shown under the control and linked to it; the control is marked invalid. */
  error?: string;
  /** A group of inputs (chips, radios) renders as fieldset + legend instead of label + one control. */
  group?: boolean;
  children: (control: ControlProps) => ReactNode;
};

export function Field({ label, aside, help, error, group = false, children }: Props) {
  const id = useId();
  const describedBy = [error && `${id}-error`, help && `${id}-help`].filter(Boolean).join(' ') || undefined;
  const control = children({ id, 'aria-invalid': Boolean(error), 'aria-describedby': describedBy });
  const labelRow = <>{label}{aside && <span className="opt">{aside}</span>}</>;
  const below = (
    <>
      {error && <div id={`${id}-error`} className="ferr" role="alert"><CrossIcon /><span>{error}</span></div>}
      {help && <div id={`${id}-help`} className="help">{help}</div>}
    </>
  );
  if (group) return <fieldset className="field" aria-describedby={describedBy}><legend className="flabel">{labelRow}</legend>{control}{below}</fieldset>;
  return <div className="field"><label className="flabel" htmlFor={id}>{labelRow}</label>{control}{below}</div>;
}
