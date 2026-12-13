export interface PrivacyCardCopy {
  id: 'direct-downloads' | 'zero-storage' | 'deleted-immediately'
  title: string
  description: string
}

export const PRIVACY_COPY = {
  footerStatus: 'No data stored · Deleted immediately',
  immediateDeletionBadge: 'Deleted immediately, never stored',
  immediateDeletionHeading: 'Nothing kept after your task',
  immediateDeletionSummary:
    'No database, no output folder, and no download links to expire. Temporary files are deleted as soon as your task finishes (best-effort on every request).',
  howItWorksIntro:
    'One simple step. Your file is checked, processed, sent straight back to your device, and deleted. We never store your files or keep history.',
  privacySectionHeading: 'Private by design, nothing stored',
  privacySectionIntro:
    'Your download starts directly from your request — no job queue and no expiring links. As soon as your file finishes, we erase every temporary copy.',
  privacyCards: [
    {
      id: 'direct-downloads',
      title: 'Direct downloads',
      description:
        'Your finished file streams straight back to your browser in the same step.',
    },
    {
      id: 'zero-storage',
      title: 'Zero storage',
      description:
        'No database, no cloud bucket, and no file history. Files are not kept after processing.',
    },
    {
      id: 'deleted-immediately',
      title: 'Deleted immediately',
      description:
        'Your original file and processed result are erased as soon as the task ends, whether it succeeds or fails (best-effort cleanup on every request).',
    },
  ] as readonly PrivacyCardCopy[],
} as const
