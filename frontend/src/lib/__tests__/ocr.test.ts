import { describe, expect, it } from 'vitest'

import { transitionOcrMode, transitionOcrPreprocess } from '@/lib/ocr'

describe('OCR option mutual-exclusivity transitions', () => {
  it('turns off preprocess with a notice when switching from skip+preprocess to force or redo', () => {
    const toForce = transitionOcrMode({ ocrMode: 'skip', preprocess: true }, 'force')
    expect(toForce).toEqual({
      ocrMode: 'force',
      preprocess: false,
      autoSwitchReason: 'preprocess_disabled_for_mode',
      notice:
        'Turned off automatically for Force OCR. Switch to Skip text to clean scans while keeping digital pages untouched.',
    })

    const toRedo = transitionOcrMode({ ocrMode: 'skip', preprocess: true }, 'redo')
    expect(toRedo).toEqual({
      ocrMode: 'redo',
      preprocess: false,
      autoSwitchReason: 'preprocess_disabled_for_mode',
      notice:
        'Turned off automatically for Redo OCR. Switch to Skip text to clean scans while keeping digital pages untouched.',
    })
  })

  it('does not emit a notice when switching modes while preprocess is already off', () => {
    expect(transitionOcrMode({ ocrMode: 'skip', preprocess: false }, 'force')).toEqual({
      ocrMode: 'force',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })

    expect(transitionOcrMode({ ocrMode: 'force', preprocess: false }, 'redo')).toEqual({
      ocrMode: 'redo',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })

    expect(transitionOcrMode({ ocrMode: 'force', preprocess: false }, 'skip')).toEqual({
      ocrMode: 'skip',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })
  })

  it('resets ocrMode to skip with a notice when enabling preprocess from force or redo', () => {
    expect(transitionOcrPreprocess({ ocrMode: 'force', preprocess: false }, true)).toEqual({
      ocrMode: 'skip',
      preprocess: true,
      autoSwitchReason: 'mode_reset_for_preprocess',
      notice: 'Switched OCR Mode to Skip text so scan cleanup can keep digital pages untouched.',
    })

    expect(transitionOcrPreprocess({ ocrMode: 'redo', preprocess: false }, true)).toEqual({
      ocrMode: 'skip',
      preprocess: true,
      autoSwitchReason: 'mode_reset_for_preprocess',
      notice: 'Switched OCR Mode to Skip text so scan cleanup can keep digital pages untouched.',
    })
  })

  it('toggles preprocess without a notice when already in skip mode', () => {
    expect(transitionOcrPreprocess({ ocrMode: 'skip', preprocess: true }, false)).toEqual({
      ocrMode: 'skip',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })

    expect(transitionOcrPreprocess({ ocrMode: 'skip', preprocess: false }, true)).toEqual({
      ocrMode: 'skip',
      preprocess: true,
      autoSwitchReason: null,
      notice: null,
    })
  })
})
