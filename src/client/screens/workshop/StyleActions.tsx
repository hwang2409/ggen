import { useState, type FormEvent } from 'react';
import type { Project } from '../../../shared';
import { Button } from '../../ui/Button';
import { Field } from '../../ui/Field';

export function StyleActions({ seed, disabled, pending, create }: {
  seed: Project['styleSeed']; disabled: boolean; pending: boolean; create: (seed: Project['styleSeed']) => void;
}) {
  const [title, setTitle] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled && title.trim()) create({ mode: 'anime', reference: title.trim() });
  };
  return <form onSubmit={submit} className="flex flex-col gap-3 border-t border-paper-line pt-4 [&_.flabel]:text-on-paper">
    <Field label="Restyle from a show">
      {(control) => <input {...control} className="dfield min-h-11 !border-paper-line !px-3 !mx-0 !w-full max-[699px]:!text-16" maxLength={80}
        value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Show title" disabled={disabled} />}
    </Field>
    <p className="text-13">Restyling starts from the approved series guide. It does not change your story.</p>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" className="!bg-on-paper !text-paper disabled:!bg-paper-2 disabled:!text-on-paper-2" disabled={disabled || !title.trim()}>Draft style from title</Button>
      <Button className="!border-paper-line !text-on-paper hover:!bg-paper-2 disabled:!text-on-paper-2" disabled={disabled || (seed.mode === 'anime' && !seed.reference)} onClick={() => create({ mode: 'anime' })}>Use built-in anime style</Button>
      <Button className="!border-paper-line !text-on-paper hover:!bg-paper-2 disabled:!text-on-paper-2" disabled={disabled || seed.mode === 'photoreal'} onClick={() => create({ mode: 'photoreal' })}>Use photoreal</Button>
    </div>
    {pending && <p role="status" className="text-13">Preparing style draft…</p>}
  </form>;
}
