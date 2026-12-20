import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import MobileQuickBar, {
  MobileHistoryControls,
  MobileQuickPill,
  MobileSelectionActionBar,
} from '@/components/tool/MobileQuickBar'

describe('MobileQuickBar', () => {
  it('renders labeled quick pills with pressed state and summary, and omits pressed on plain actions', () => {
    const onToggle = vi.fn()
    const onReset = vi.fn()
    render(
      <MobileQuickBar
        testId="quick-bar"
        groupLabel="Quick controls"
        summary="Active · 50%"
        summaryTestId="quick-summary"
      >
        <MobileQuickPill pressed onClick={onToggle}>
          Active
        </MobileQuickPill>
        <MobileQuickPill pressed={false} onClick={vi.fn()}>
          Inactive
        </MobileQuickPill>
        <MobileQuickPill onClick={vi.fn()}>Step</MobileQuickPill>
        <MobileQuickPill variant="outline" disabled onClick={onReset}>
          Reset
        </MobileQuickPill>
      </MobileQuickBar>,
    )

    const bar = screen.getByTestId('quick-bar')
    const group = within(bar).getByRole('group', { name: 'Quick controls' })
    const active = within(group).getByRole('button', { name: 'Active' })
    const inactive = within(group).getByRole('button', { name: 'Inactive' })
    const step = within(group).getByRole('button', { name: 'Step' })
    const reset = within(group).getByRole('button', { name: 'Reset' })

    expect(active).toHaveAttribute('aria-pressed', 'true')
    expect(inactive).toHaveAttribute('aria-pressed', 'false')
    expect(step).not.toHaveAttribute('aria-pressed')
    expect(reset).toBeDisabled()
    expect(within(bar).getByTestId('quick-summary')).toHaveTextContent('Active · 50%')

    for (const button of [active, inactive, step, reset]) {
      expect(button).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-accent')
    }

    fireEvent.click(active)
    expect(onToggle).toHaveBeenCalledTimes(1)
    fireEvent.click(reset)
    expect(onReset).not.toHaveBeenCalled()
  })

  it('supports icon pills, ghost variant, nav group, history controls, and selection action bar with focus rings', () => {
    const onSelect = vi.fn()
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    const onEdit = vi.fn()
    const onDelete = vi.fn()

    render(
      <MobileQuickBar
        testId="editor-bar"
        groupLabel="Editor tools"
        groupAs="nav"
        scrollable
        trailing={
          <MobileHistoryControls
            testId="editor-history"
            canUndo
            canRedo={false}
            onUndo={onUndo}
            onRedo={onRedo}
          />
        }
        footer={
          <MobileSelectionActionBar
            testId="editor-selection"
            ariaLabel="Signature field actions"
            label="Signature selected"
            onEdit={onEdit}
            onDelete={onDelete}
          />
        }
      >
        <MobileQuickPill
          icon={<span data-testid="pill-icon" aria-hidden="true">*</span>}
          pressed
          onClick={onSelect}
        >
          <span>Signature</span>
        </MobileQuickPill>
        <MobileQuickPill variant="ghost" pressed={false} onClick={vi.fn()}>
          Pan
        </MobileQuickPill>
      </MobileQuickBar>,
    )

    const bar = screen.getByTestId('editor-bar')
    const nav = within(bar).getByRole('navigation', { name: 'Editor tools' })
    const sigBtn = within(nav).getByRole('button', { name: 'Signature' })
    const panBtn = within(nav).getByRole('button', { name: 'Pan' })
    expect(within(sigBtn).getByTestId('pill-icon')).toBeInTheDocument()
    expect(sigBtn).toHaveAttribute('aria-pressed', 'true')
    expect(panBtn).toHaveAttribute('aria-pressed', 'false')

    const history = within(bar).getByTestId('editor-history')
    const undoBtn = within(history).getByRole('button', { name: 'Undo' })
    const redoBtn = within(history).getByRole('button', { name: 'Redo' })
    expect(undoBtn).toBeEnabled()
    expect(redoBtn).toBeDisabled()

    const selection = within(bar).getByTestId('editor-selection')
    expect(selection).toHaveAttribute('role', 'group')
    expect(selection).toHaveAttribute('aria-label', 'Signature field actions')
    expect(selection).toHaveTextContent('Signature selected')
    const editBtn = within(selection).getByRole('button', { name: 'Edit' })
    const deleteBtn = within(selection).getByRole('button', { name: 'Delete' })

    for (const button of [sigBtn, panBtn, undoBtn, redoBtn, editBtn, deleteBtn]) {
      expect(button).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-accent')
    }

    fireEvent.click(sigBtn)
    fireEvent.click(undoBtn)
    fireEvent.click(redoBtn)
    fireEvent.click(editBtn)
    fireEvent.click(deleteBtn)

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(onRedo).not.toHaveBeenCalled()
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onDelete).toHaveBeenCalledTimes(1)
  })

  it('supports embedded MobileSelectionActionBar with custom deleteLabel', () => {
    const onEdit = vi.fn()
    const onDelete = vi.fn()
    render(
      <MobileSelectionActionBar
        testId="embedded-selection"
        ariaLabel="Page 1 box actions"
        label="Page 1 box selected"
        onEdit={onEdit}
        onDelete={onDelete}
        deleteLabel="Remove"
        embedded
        className="border-t border-border"
      />,
    )

    const bar = screen.getByTestId('embedded-selection')
    expect(bar).toHaveClass('border-t', 'border-border')
    expect(bar).not.toHaveClass('shadow-sm')
    const removeBtn = within(bar).getByRole('button', { name: 'Remove' })
    expect(removeBtn).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-accent')
    fireEvent.click(removeBtn)
    expect(onDelete).toHaveBeenCalledTimes(1)
  })
})
