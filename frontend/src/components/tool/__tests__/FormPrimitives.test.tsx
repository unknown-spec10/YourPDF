import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import FormField from '../FormField'
import PasswordField from '../PasswordField'

describe('FormField', () => {
  it('generates unique IDs and binds label htmlFor to the rendered control', () => {
    render(
      <div>
        <FormField label="First field" hint="Helper text">
          {(id) => <input id={id} type="text" />}
        </FormField>
        <FormField label="Second field" error="Required">
          {(id) => (
            <select id={id}>
              <option value="a">A</option>
            </select>
          )}
        </FormField>
      </div>,
    )

    const firstInput = screen.getByLabelText('First field')
    const secondSelect = screen.getByLabelText('Second field')

    expect(firstInput.tagName).toBe('INPUT')
    expect(secondSelect.tagName).toBe('SELECT')
    expect(firstInput.id).toBeTruthy()
    expect(secondSelect.id).toBeTruthy()
    expect(firstInput.id).not.toBe(secondSelect.id)
    expect(screen.getByText('Helper text')).toBeInTheDocument()
    expect(screen.getByText('Required')).toBeInTheDocument()
  })
})

describe('PasswordField', () => {
  it('binds label to input and toggles visibility with dynamic aria-label', () => {
    const onChange = vi.fn()
    render(
      <PasswordField
        label="Open password"
        value="secret"
        onChange={onChange}
        placeholder="Enter password"
      />,
    )

    const input = screen.getByLabelText('Open password') as HTMLInputElement
    expect(input).toHaveAttribute('type', 'password')
    expect(input.value).toBe('secret')

    const toggle = screen.getByRole('button', { name: 'Show password' })
    fireEvent.click(toggle)

    expect(input).toHaveAttribute('type', 'text')
    expect(toggle).toHaveAttribute('aria-label', 'Hide password')

    fireEvent.click(toggle)
    expect(input).toHaveAttribute('type', 'password')
    expect(toggle).toHaveAttribute('aria-label', 'Show password')

    fireEvent.change(input, { target: { value: 'updated' } })
    expect(onChange).toHaveBeenCalledWith('updated')
  })
})
