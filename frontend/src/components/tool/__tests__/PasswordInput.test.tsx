import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import FormField from '../FormField'
import PasswordInput from '../PasswordInput'

describe('PasswordInput', () => {
  it('toggles visibility and updates aria-label and title', () => {
    const onChange = vi.fn()
    render(
      <PasswordInput
        id="pw"
        value="secret"
        onChange={onChange}
        placeholder="Enter password"
        showLabel="Show password"
        hideLabel="Hide password"
      />,
    )

    const input = screen.getByPlaceholderText('Enter password')
    const toggle = screen.getByRole('button', { name: 'Show password' })

    expect(input).toHaveAttribute('type', 'password')
    expect(toggle).toHaveAttribute('aria-label', 'Show password')
    expect(toggle).toHaveAttribute('title', 'Show password')

    fireEvent.click(toggle)
    expect(input).toHaveAttribute('type', 'text')
    expect(toggle).toHaveAttribute('aria-label', 'Hide password')
    expect(toggle).toHaveAttribute('title', 'Hide password')

    fireEvent.click(toggle)
    expect(input).toHaveAttribute('type', 'password')
    expect(toggle).toHaveAttribute('aria-label', 'Show password')
    expect(toggle).toHaveAttribute('title', 'Show password')
  })

  it('keeps visibility revealed even when value is empty or cleared', () => {
    const { rerender } = render(
      <PasswordInput
        value=""
        onChange={() => undefined}
        placeholder="Enter password"
        showLabel="Show password"
        hideLabel="Hide password"
      />,
    )

    const input = screen.getByPlaceholderText('Enter password')
    const toggle = screen.getByRole('button', { name: 'Show password' })

    fireEvent.click(toggle)
    expect(input).toHaveAttribute('type', 'text')

    rerender(
      <PasswordInput
        value="abc"
        onChange={() => undefined}
        placeholder="Enter password"
        showLabel="Show password"
        hideLabel="Hide password"
      />,
    )
    expect(input).toHaveAttribute('type', 'text')

    rerender(
      <PasswordInput
        value=""
        onChange={() => undefined}
        placeholder="Enter password"
        showLabel="Show password"
        hideLabel="Hide password"
      />,
    )
    expect(input).toHaveAttribute('type', 'text')
  })

  it('applies error border classes when aria-invalid or invalid is set', () => {
    const { rerender } = render(
      <PasswordInput
        value=""
        onChange={() => undefined}
        placeholder="Password"
        showLabel="Show"
        hideLabel="Hide"
      />,
    )

    const input = screen.getByPlaceholderText('Password')
    expect(input).toHaveClass('border-input-border', 'focus:border-accent')
    expect(input).not.toHaveClass('border-danger')

    rerender(
      <PasswordInput
        value=""
        onChange={() => undefined}
        placeholder="Password"
        aria-invalid={true}
        showLabel="Show"
        hideLabel="Hide"
      />,
    )
    expect(input).toHaveClass('border-danger', 'focus:border-danger')
    expect(input).toHaveAttribute('aria-invalid', 'true')

    rerender(
      <PasswordInput
        value=""
        onChange={() => undefined}
        placeholder="Password"
        invalid={true}
        showLabel="Show"
        hideLabel="Hide"
      />,
    )
    expect(input).toHaveClass('border-danger', 'focus:border-danger')
    expect(input).toHaveAttribute('aria-invalid', 'true')
  })

  it('supports md (default) and sm size variants', () => {
    const { rerender } = render(
      <PasswordInput
        value=""
        onChange={() => undefined}
        placeholder="Sized"
        showLabel="Show"
        hideLabel="Hide"
      />,
    )

    const input = screen.getByPlaceholderText('Sized')
    const toggle = screen.getByRole('button', { name: 'Show' })

    expect(input).toHaveClass('h-11', 'pl-3.5', 'pr-10')
    expect(toggle).toHaveClass('inset-y-0', 'right-0', 'px-3')

    rerender(
      <PasswordInput
        value=""
        onChange={() => undefined}
        placeholder="Sized"
        size="sm"
        showLabel="Show"
        hideLabel="Hide"
      />,
    )

    expect(input).toHaveClass('h-10', 'pl-3', 'pr-9')
    expect(toggle).toHaveClass('inset-y-0', 'right-0', 'px-2.5')

    rerender(
      <PasswordInput
        value=""
        onChange={() => undefined}
        aria-label="Compact password"
        placeholder="Sized"
        size="xs"
        showLabel="Show"
        hideLabel="Hide"
      />,
    )

    expect(screen.getByLabelText('Compact password')).toBe(input)
    expect(input).toHaveClass('h-8', 'pl-2', 'pr-8', 'text-xs')
    expect(toggle).toHaveClass('inset-y-0', 'right-0', 'px-2')
  })

  it('forwards FormField control props (id, aria-describedby, aria-invalid)', () => {
    render(
      <FormField
        label="Open password"
        hint="Use at least 8 characters."
        error="Passwords do not match."
      >
        {(fieldProps) => (
          <PasswordInput
            {...fieldProps}
            value="abc"
            onChange={() => undefined}
            showLabel="Show open password"
            hideLabel="Hide open password"
          />
        )}
      </FormField>,
    )

    const input = screen.getByLabelText('Open password')
    const hint = screen.getByText('Use at least 8 characters.')
    const error = screen.getByText('Passwords do not match.')

    expect(input.id).toBeTruthy()
    expect(input).toHaveAttribute('aria-describedby', `${hint.id} ${error.id}`)
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveClass('border-danger', 'focus:border-danger')
  })
})
