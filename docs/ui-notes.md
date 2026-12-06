# UI notes

Short record of the interface decisions that are easy to undo by accident. Each section links the
render it was verified against.

## Colour: terracotta as a 5% signal, not a surface

The brand mark is terracotta, so the accent follows it — but the exact brand hex cannot fill a
button: `#D46537` measures **3.67:1** against white text, below the 4.5:1 our 14 px CTA needs.
The accent therefore has two jobs:

| Token | Value (light) | Role |
| --- | --- | --- |
| `--accent` | `#B04E27` | fills and text: 5.30:1 with white, 4.74:1 on the canvas |
| `--accent-signal` | `#D46537` | borders, focus rings, tints — non-text only, 3.29:1 |
| `--ring` | `var(--accent-signal)` | solid, because a 70% tint measures 2.28:1 |
| `--added` / `--removed` | tints of `--success` / `--danger` | compare highlights; never used as text colours |

Dark mode lifts the accent to `#E07A4F` (6.10:1) on a warm espresso canvas (`#161614`) rather than
cold slate, because orange looks accidental against blue-greys. Errors moved to crimson `#B3261E`
so "problem" never reads as "brand".

![Light palette](preview-palette-light.png)
![Dark palette](preview-palette-dark.png)

## One primary action per screen

Exactly one accent-filled button per view. Secondary actions (Replace, Start over, Preview) stay
neutral. On the marketing page the nav "Source" button was demoted to secondary so the hero CTA is
the only brand fill above the fold.

## Density: the tool directory

Three columns pushed the last card below the 900 px fold. Four columns at `xl` with the icon on
the title's line keep the directory compact. The catalog keeps growing, so do not pin a pixel
height here — check the fold at the current `TOOL_COUNT` instead.
Cards are tinted by intent: amber = organise, sage = convert, plum = security.
Next prefetched all 33 route chunks on viewport entry (2.4 MB, 186 requests) before a click, so
only the first eight cards prefetch; the rest load on click. `prefetch={false}` also disables
hover prefetch, which is why the cap is positional rather than a `Link` variant.

![Tool directory](preview-tools-directory.png)

## The active workspace owns the viewport

Adding a file switches the page from a centred dropzone to a work surface, and that switch is a
contract, not just styling:

- The header collapses to one compact row (back arrow + icon + title, no subtitle).
- On `lg` the frame is exactly `calc(100dvh - var(--navbar-h))` and there is **one** scroll
  region inside it; the page itself does not scroll.
- The global footer is hidden while `[data-active-workspace="true"]` is present, because it would
  otherwise add ~250 px below `<main>` and create a second scrollbar.
- The settings column is capped at `calc(100dvh - var(--navbar-h) - var(--workspace-chrome-h))`
  so its sticky submit button can never be clipped.

The two variables live in `globals.css`; do not reintroduce `4rem` / `13.5rem` literals in a
component. `ToolPageLayout` owns this frame, and `/workflows` uses it too even though it has no
dropzone.

## Sticky controls

A long preview must not scroll the controls out of reach. In the active workspace the settings
column is sticky at the top of the shell's scrollport, with its own bounded scroll area and no
`overscroll-behavior: contain`. The compact header and file bar sit above that scrollport.

![Sticky controls](preview-sticky-controls.png)

## Preview grids are capped

A page-tile preview (split, organize, merge) mounts one embedded PDF viewer per tile, and each
viewer loads the whole blob. Uncapped, a 100-page split mounted 100 viewers and froze the tab.
`PREVIEW_TILE_LIMIT` in `components/tool/PreviewPane.tsx` caps the mounted tiles at 12 and the
last cell becomes a non-interactive `+N more` tile. The **total** in the header and the pages
sent to the server are always the real count — only the preview is capped.

## Scrolling over a preview

A preview that captures the wheel makes the page feel broken: with the cursor over a large
preview the page refuses to move until the pointer leaves it. Two rules keep that from happening.

- **No `overscroll-behavior: contain` on inline panes.** It stops the wheel at the pane's edge, so
  the page never continues. Chaining is the behaviour people expect: the pane scrolls, then the
  page does. Modals keep `contain` (`dialog:modal`, `::backdrop`), because the page behind them is
  inert anyway.
- **Previews never swallow the wheel.** PDF previews are PDF.js canvases
  (`components/pdf/PdfPagePreview.tsx`), so the page scrolls normally over one and a click reaches
  the wrapper that opens the zoom dialog. The one remaining inline iframe is the sandboxed HTML
  preview in web-to-pdf; it stays pointer-transparent
  (`iframe:not(dialog iframe):not([data-scrollable-preview])`) for the same reason. Dialogs opt
  back in (`dialog iframe`), and the editor live preview opts in with `data-scrollable-preview`,
  where scrolling the document is the point.

PDF previews are a canvas, never an embedded document. A desktop browser has a built-in PDF viewer
for iframes; a phone browser does not, and substitutes a download card carrying the blob URL's
UUID and an "Open" button - so every preview pane was blank on mobile. PDF.js draws the page
itself, which also removed the crop offsets the old tiles used to hide the viewer chrome.
`pdf-preview.test.ts` fails if a tool page or shared PDF component embeds a PDF again.

Verified by driving a real browser: with the pointer over a PDF preview the page scrolled
0 -> 500 -> 1000 -> 1500 px; over an image preview it scrolled immediately; with a zoom dialog
open, the page stayed at 0 while the document inside the dialog scrolled. `scroll-traps.test.ts`
guards both rules.

## Result state: hand-off, not a dead end

The done screen offers the download, Web Share (where the platform can share files), and
"continue with this file" chaining into Compress / Redact / Protect / Add page numbers, carried
across the navigation by IndexedDB rather than a re-upload.

![Result with chaining](preview-chaining.png)

## Warnings, not blocks

Rewriting a digitally signed PDF invalidates its signature. Refusing would block legitimate work,
so the response carries `X-Job-Notice` (prose) and `X-Job-Code` (a stable code) and the result
screen shows the prose in amber — the download is still offered. Branch on the code in UI logic;
the sentence is copy and may be reworded.

![Signature warning](preview-signature-warning.png)

## Brand assets

Light and dark lockups are separate files, not a tinted one: the mark's black arm and the wordmark
ink are part of the design. The favicon swaps from the app's own theme state (an OS media query
cannot follow an in-app toggle). Sources live in `brand-source/`.

![Brand assets](preview-brand.png)
