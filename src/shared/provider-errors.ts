export const CONTENT_REJECTION = 'content_rejected';
export const CONTENT_CHECK_MESSAGE = 'The content could not be processed because it contained material flagged by a content checker.';
export const CONTENT_REJECTION_TITLE = 'Rejected by the provider’s content check';

export function isContentRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  // Older attempts saved only the flattened fal validation message.
  return code === CONTENT_REJECTION || (typeof message === 'string' && message.includes(CONTENT_CHECK_MESSAGE));
}
