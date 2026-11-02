/** UX spec §8: inline attachment previews before `See all`. */
export const INLINE_ATTACHMENT_LIMIT = 3;

export function inlineAttachmentPreview(count: number): { visible: number; seeAll: boolean } {
  return { visible: Math.min(count, INLINE_ATTACHMENT_LIMIT), seeAll: count > INLINE_ATTACHMENT_LIMIT };
}
