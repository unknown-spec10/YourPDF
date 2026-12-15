import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import FormField from '../FormField'

describe('FormField', () => {
  it('associates the label and control with a unique generated id', () => {
    render(
      <>
        <FormField label="Watermark Text">
          {(fieldProps) => <input {...fieldProps} type="text" />}
        </FormField>
        <FormField label="Pages to stamp">
          {(fieldProps) => <input {...fieldProps} type="text" />}
        </FormField>
      </>,
    )

    const watermarkInput = screen.getByLabelText('Watermark Text')
    const pagesInput = screen.getByLabelText('Pages to stamp')

    expect(watermarkInput.id).toBeTruthy()
    expect(pagesInput.id).toBeTruthy()
    expect(watermarkInput.id).not.toBe(pagesInput.id)

    const watermarkLabel = screen.getByText('Watermark Text').closest('label')
    expect(watermarkLabel).toHaveAttribute('for', watermarkInput.id)
  })

  it('wires hint and error text via aria-describedby and sets aria-invalid on error', () => {
    render(
      <FormField
        label="Pages"
        hint="Use ranges like 1-3, 5."
        error="Page range is out of bounds."
      >
        {(fieldProps) => <input {...fieldProps} type="text" />}
      </FormField>,
    )

    const input = screen.getByLabelText('Pages')
    const hint = screen.getByText('Use ranges like 1-3, 5.')
    const error = screen.getByText('Page range is out of bounds.')

    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute('aria-describedby', `${hint.id} ${error.id}`)
  })

  it('omits aria-describedby and aria-invalid when neither hint nor error is provided', () => {
    render(
      <FormField label="Password">
        {(fieldProps) => <input {...fieldProps} type="password" />}
      </FormField>,
    )

    const input = screen.getByLabelText('Password')
    expect(input).not.toHaveAttribute('aria-describedby')
    expect(input).not.toHaveAttribute('aria-invalid')
  })

  it('supports visually hidden labels via srOnlyLabel while preserving programmatic association', () => {
    render(
      <FormField label="Search extracted text" srOnlyLabel>
        {(fieldProps) => <input {...fieldProps} type="text" placeholder="Search..." />}
      </FormField>,
    )

    const input = screen.getByLabelText('Search extracted text')
    const label = screen.getByText('Search extracted text')

    expect(input).toBeInTheDocument()
    expect(label).toHaveClass('sr-only')
  })

  it('preserves the control DOM node when inline error state toggles', () => {
    const { rerender } = render(
      <FormField label="Pages" layout="inline">
        {(fieldProps) => <input {...fieldProps} type="text" />}
      </FormField>,
    )

    const before = screen.getByLabelText('Pages')
    rerender(
      <FormField label="Pages" layout="inline" error="Invalid range.">
        {(fieldProps) => <input {...fieldProps} type="text" />}
      </FormField>,
    )
    const after = screen.getByLabelText('Pages')

    expect(after).toBe(before)
    expect(after).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Invalid range.')).toBeInTheDocument()
  })
})
