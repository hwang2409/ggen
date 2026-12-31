import { CONTENT_REJECTION_TITLE } from '../../../shared/provider-errors';
import { Link } from '../../route';
import { AlertIcon } from '../../ui/icons';

export function ContentRejectedPanel({ kind, storyHref }: { kind: 'clip' | 'keyframe' | 'end_keyframe'; storyHref: string }) {
  return (
    <div className="err-block" role="alert">
      <p className="flex items-center gap-2 font-semibold text-fg"><AlertIcon className="i text-red-text" />{CONTENT_REJECTION_TITLE}</p>
      <p className="text-13 text-fg-2">
        Edit the shot action or {kind === 'clip' ? 'motion prompt' : kind === 'end_keyframe' ? 'end position' : 'image prompt'}. The call was settled at the reserved amount because the provider did not confirm the charge.
      </p>
      <Link href={storyHref} className="btn text sm no-underline">Edit shot</Link>
    </div>
  );
}
