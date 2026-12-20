'use client'

import { useEffect } from 'react'
import { isEditableTarget } from '@/lib/keyboard'

export interface UseUndoRedoShortcutsOptions {
  onUndo: () => void
  onRedo: () => void
  enabled?: boolean
  allowCheckableInputs?: boolean
}

/**
 * Registers a global `window` `keydown` listener for `Ctrl/Cmd+Z`,
 * `Ctrl/Cmd+Shift+Z`, and `Ctrl/Cmd+Y`, guarding against `Alt`-modified keys,
 * editable targets, open native dialogs, and inactive/disabled editor states.
 */
export function useUndoRedoShortcuts({
  onUndo,
  onRedo,
  enabled = true,
  allowCheckableInputs = false,
}: UseUndoRedoShortcutsOptions): void {
  useEffect(() => {
    if (!enabled) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.altKey) return
      if (!(event.ctrlKey || event.metaKey)) return

      const targetOptions = allowCheckableInputs ? { allowCheckableInputs: true } : undefined
      if (
        isEditableTarget(event.target, targetOptions) ||
        isEditableTarget(document.activeElement, targetOptions)
      ) {
        return
      }

      const key = event.key.toLowerCase()
      if (key === 'z') {
        event.preventDefault()
        if (event.shiftKey) {
          onRedo()
        } else {
          onUndo()
        }
      } else if (key === 'y' && !event.shiftKey) {
        event.preventDefault()
        onRedo()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [allowCheckableInputs, enabled, onRedo, onUndo])
}
