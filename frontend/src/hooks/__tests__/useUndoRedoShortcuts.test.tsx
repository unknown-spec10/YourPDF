import { fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  useUndoRedoShortcuts,
  type UseUndoRedoShortcutsOptions,
} from '@/hooks/useUndoRedoShortcuts'

function ShortcutHarness(props: UseUndoRedoShortcutsOptions) {
  useUndoRedoShortcuts(props)
  return null
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('useUndoRedoShortcuts', () => {
  it('handles Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, and Ctrl/Cmd+Y', () => {
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    render(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} />)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'Z', metaKey: true })
    expect(onUndo).toHaveBeenCalledTimes(2)
    expect(onRedo).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: 'Z', metaKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'Y', metaKey: true })
    expect(onRedo).toHaveBeenCalledTimes(4)
  })

  it('ignores Alt-modified keys, Ctrl+Shift+Y, and unmodified keys', () => {
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    render(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} />)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, altKey: true })
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true, altKey: true })
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: 'z' })
    fireEvent.keyDown(window, { key: 'y' })

    expect(onUndo).not.toHaveBeenCalled()
    expect(onRedo).not.toHaveBeenCalled()
  })

  it('respects the enabled flag', () => {
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    const { rerender } = render(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} enabled={false} />)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
    expect(onRedo).not.toHaveBeenCalled()

    rerender(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} enabled={true} />)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(1)
  })

  it('removes the window listener when disabled or unmounted', () => {
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    const { rerender, unmount } = render(
      <ShortcutHarness onUndo={onUndo} onRedo={onRedo} enabled={true} />,
    )

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(1)

    rerender(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} enabled={false} />)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(onRedo).not.toHaveBeenCalled()

    rerender(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} enabled={true} />)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(2)

    unmount()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(2)
  })

  it('blocks shortcuts when event.target or document.activeElement is editable or inside an open dialog', () => {
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    render(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} />)

    const input = document.createElement('input')
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    const dialogButton = document.createElement('button')
    dialog.append(dialogButton)
    document.body.append(input, dialog)

    // Editable event.target
    fireEvent.keyDown(input, { key: 'z', ctrlKey: true })
    // Open dialog event.target
    fireEvent.keyDown(dialogButton, { key: 'z', ctrlKey: true })
    // Editable document.activeElement even when event fires on window
    input.focus()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })

    expect(onUndo).not.toHaveBeenCalled()
    expect(onRedo).not.toHaveBeenCalled()
  })

  it('honors allowCheckableInputs for checkbox and radio controls', () => {
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    render(<ShortcutHarness onUndo={onUndo} onRedo={onRedo} allowCheckableInputs />)

    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    const textInput = document.createElement('input')
    textInput.type = 'text'
    document.body.append(checkbox, textInput)

    checkbox.focus()
    fireEvent.keyDown(checkbox, { key: 'z', ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(1)

    textInput.focus()
    fireEvent.keyDown(textInput, { key: 'z', ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(1)
  })
})
