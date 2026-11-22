/**
 * The inline preview pane: one scroll region for a first-page preview plus its caption.
 *
 * This class was copy-pasted into 20 tool pages and drifted (different `min-h`, different
 * `max-h`, one copy added `flex flex-col items-center`). Kept here so the height policy is a
 * single decision.
 *
 * The old copy combined `min-h-[520px]` with `max-h-[68vh]`: below a ~765 px viewport the
 * minimum won, so the pane grew past its own cap and pushed the primary action out of the
 * workspace scrollport. A cap with no minimum cannot do that — the frame inside already has
 * `aspect-[3/4]`, so the pane is never empty.
 */
export const PREVIEW_PANE_CLASS = 'max-h-[52vh] lg:max-h-[68vh] overflow-y-auto overflow-x-hidden'
