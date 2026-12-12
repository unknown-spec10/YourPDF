'use client'

import { ArrowDown, ArrowUp, X } from 'lucide-react'

export interface ReorderControlsProps {
  index: number
  count: number
  onMoveUp: () => void
  onMoveDown: () => void
  onRemove: () => void
  moveUpLabel: string
  moveDownLabel: string
  removeLabel: string
  moveUpTitle?: string
  moveDownTitle?: string
  removeTitle?: string
  className?: string
}

const MOVE_BUTTON_CLASS =
  'h-7 w-7 flex items-center justify-center rounded-lg border border-border text-muted hover:bg-background hover:text-foreground transition-all disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer'

const REMOVE_BUTTON_CLASS =
  'h-7 w-7 flex items-center justify-center rounded-lg border border-border text-muted hover:text-danger hover:border-danger/40 hover:bg-danger-subtle transition-all cursor-pointer'

/**
 * Shared Move Up, Move Down, and Remove action buttons for ordered lists.
 *
 * Uses explicit `type="button"`, `aria-hidden="true"` on decorative icons, boundary
 * disabled states, and muted-to-danger hover styling on the remove action.
 */
export function ReorderControls({
  index,
  count,
  onMoveUp,
  onMoveDown,
  onRemove,
  moveUpLabel,
  moveDownLabel,
  removeLabel,
  moveUpTitle = 'Move up',
  moveDownTitle = 'Move down',
  removeTitle = 'Remove',
  className = '',
}: ReorderControlsProps) {
  return (
    <div className={`flex items-center gap-1.5 shrink-0 ${className}`.trim()}>
      <button
        type="button"
        onClick={onMoveUp}
        disabled={index <= 0}
        className={MOVE_BUTTON_CLASS}
        aria-label={moveUpLabel}
        title={moveUpTitle}
      >
        <ArrowUp className="h-4 w-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onMoveDown}
        disabled={index >= count - 1}
        className={MOVE_BUTTON_CLASS}
        aria-label={moveDownLabel}
        title={moveDownTitle}
      >
        <ArrowDown className="h-4 w-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onRemove}
        className={REMOVE_BUTTON_CLASS}
        aria-label={removeLabel}
        title={removeTitle}
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}

export default ReorderControls
