import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { useBatchZipStem } from '../useBatchZipStem'

describe('useBatchZipStem', () => {
  it('splits zipName, applies custom edits, and resets when zipName changes', () => {
    const { result, rerender } = renderHook(
      ({ zipName }) => useBatchZipStem({ zipName, fallbackStem: 'batch_files' }),
      { initialProps: { zipName: 'compressed_files.zip' } },
    )

    expect(result.current.zipStem).toBe('compressed_files')
    expect(result.current.resolvedZipName).toBe('compressed_files.zip')

    act(() => {
      result.current.setZipStem('quarterly-bundle.zip')
    })

    expect(result.current.zipStem).toBe('quarterly-bundle.zip')
    expect(result.current.resolvedZipName).toBe('quarterly-bundle.zip')

    rerender({ zipName: 'rotated_files.zip' })

    expect(result.current.zipStem).toBe('rotated_files')
    expect(result.current.resolvedZipName).toBe('rotated_files.zip')
  })

  it('sanitizes rawStem with fallbackStem and resets when the sanitized default changes', () => {
    const { result, rerender } = renderHook(
      ({ rawStem }) => useBatchZipStem({ rawStem, fallbackStem: 'workflow_batch' }),
      { initialProps: { rawStem: '' } },
    )

    expect(result.current.zipStem).toBe('workflow_batch')
    expect(result.current.resolvedZipName).toBe('workflow_batch.zip')

    act(() => {
      result.current.setZipStem('custom-export')
    })
    expect(result.current.resolvedZipName).toBe('custom-export.zip')

    rerender({ rawStem: 'Invoice: Q4/2026' })
    expect(result.current.zipStem).toBe('Invoice_ Q4_2026')
    expect(result.current.resolvedZipName).toBe('Invoice_ Q4_2026.zip')
  })
})
