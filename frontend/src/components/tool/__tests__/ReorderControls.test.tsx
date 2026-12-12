import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ReorderControls } from '../ReorderControls'

describe('ReorderControls', () => {
  it('renders type="button" controls with item-specific labels, titles, and aria-hidden icons', () => {
    const onMoveUp = vi.fn()
    const onMoveDown = vi.fn()
    const onRemove = vi.fn()

    render(
      <ReorderControls
        index={1}
        count={3}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onRemove={onRemove}
        moveUpLabel="Move beta.pdf up"
        moveDownLabel="Move beta.pdf down"
        removeLabel="Remove beta.pdf"
        moveUpTitle="Move up"
        moveDownTitle="Move down"
        removeTitle="Remove file"
      />,
    )

    const upButton = screen.getByRole('button', { name: 'Move beta.pdf up' })
    const downButton = screen.getByRole('button', { name: 'Move beta.pdf down' })
    const removeButton = screen.getByRole('button', { name: 'Remove beta.pdf' })

    for (const button of [upButton, downButton, removeButton]) {
      expect(button).toHaveAttribute('type', 'button')
      expect(button).toBeEnabled()
      const svg = button.querySelector('svg')
      expect(svg).not.toBeNull()
      expect(svg).toHaveAttribute('aria-hidden', 'true')
    }

    expect(upButton).toHaveAttribute('title', 'Move up')
    expect(downButton).toHaveAttribute('title', 'Move down')
    expect(removeButton).toHaveAttribute('title', 'Remove file')
    expect(removeButton.className).toContain('text-muted')
    expect(removeButton.className).toContain('hover:text-danger')

    fireEvent.click(upButton)
    fireEvent.click(downButton)
    fireEvent.click(removeButton)

    expect(onMoveUp).toHaveBeenCalledTimes(1)
    expect(onMoveDown).toHaveBeenCalledTimes(1)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('disables Move Up at index 0 and Move Down at the last index', () => {
    const onMoveUp = vi.fn()
    const onMoveDown = vi.fn()
    const onRemove = vi.fn()

    const { rerender } = render(
      <ReorderControls
        index={0}
        count={2}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onRemove={onRemove}
        moveUpLabel="Move first up"
        moveDownLabel="Move first down"
        removeLabel="Remove first"
      />,
    )

    expect(screen.getByRole('button', { name: 'Move first up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move first down' })).toBeEnabled()

    rerender(
      <ReorderControls
        index={1}
        count={2}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onRemove={onRemove}
        moveUpLabel="Move second up"
        moveDownLabel="Move second down"
        removeLabel="Remove second"
      />,
    )

    expect(screen.getByRole('button', { name: 'Move second up' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Move second down' })).toBeDisabled()
  })

  it('disables both move buttons when count is 1 while keeping Remove enabled', () => {
    render(
      <ReorderControls
        index={0}
        count={1}
        onMoveUp={vi.fn()}
        onMoveDown={vi.fn()}
        onRemove={vi.fn()}
        moveUpLabel="Move solo up"
        moveDownLabel="Move solo down"
        removeLabel="Remove solo"
      />,
    )

    expect(screen.getByRole('button', { name: 'Move solo up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move solo down' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remove solo' })).toBeEnabled()
  })
})
