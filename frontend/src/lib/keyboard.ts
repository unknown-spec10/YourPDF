export interface IsEditableTargetOptions {
  /** Exempt checkbox and radio `<input>` elements so tile/item selection controls still allow global shortcuts. */
  allowCheckableInputs?: boolean
  /** Block targets inside an open native `<dialog open>`. Defaults to `true`. */
  blockOpenDialog?: boolean
}

const CONTENTEDITABLE_ANCESTOR_SELECTOR =
  '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'

/**
 * Returns true when an event target (or active element) belongs to an editable
 * control, a contenteditable surface, or (by default) an open `<dialog>`.
 * Resolves non-Element `Node` targets (such as text nodes) via `parentElement`.
 */
export function isEditableTarget(
  target: EventTarget | null,
  options?: IsEditableTargetOptions,
): boolean {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null
  if (!element) return false

  const blockOpenDialog = options?.blockOpenDialog ?? true
  if (blockOpenDialog && element.closest('dialog[open]')) {
    return true
  }

  if (
    (element instanceof HTMLElement && element.isContentEditable) ||
    Boolean(element.closest(CONTENTEDITABLE_ANCESTOR_SELECTOR))
  ) {
    return true
  }

  const tag = element.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') {
    return true
  }
  if (tag === 'INPUT') {
    if (options?.allowCheckableInputs) {
      const inputType = (element as HTMLInputElement).type.toLowerCase()
      return inputType !== 'checkbox' && inputType !== 'radio'
    }
    return true
  }

  return false
}
