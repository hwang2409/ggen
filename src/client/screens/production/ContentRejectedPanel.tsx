import { CONTENT_REJECTION_TITLE } from '../../../shared/provider-errors';
import { Link } from '../../route';
import { AlertIcon } from '../../ui/icons';

/** `kind` 'image' is a start keyframe whose prompt leaves the action out (`startKeyframeShowsAction`). */
export function ContentRejectedPanel({ kind, storyHref }: { kind: 'clip' | 'keyframe' | 'image' | 'end_keyframe'; storyHref: string }) {
  const edit = kind === 'image' ? 'Edit the shot image prompt'
    : `Edit the shot action or ${kind === 'clip' ? 'motion prompt' : kind === 'end_keyframe' ? 'end position' : 'image prompt'}`;
  return (
    <div className="err-block" role="alert">
      <p className="flex items-center gap-2 font-semibold text-fg"><AlertIcon className="i text-red-text" />{CONTENT_REJECTION_TITLE}</p>
      <p className="text-13 text-fg-2">
        {edit}. The call was settled at the reserved amount because the provider did not confirm the charge.
      </p>
      <Link href={storyHref} className="btn text sm no-underline">Edit shot</Link>
    </div>
  );
}
