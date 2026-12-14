import { describe, expect, it } from 'vitest'

import {
  BUILTIN_RECIPES,
  MAX_WORKFLOW_STEPS,
  WORKFLOW_STORAGE_KEY,
  cloneRecipe,
  decodeWorkflowHash,
  encodeWorkflowHash,
  loadCustomRecipes,
  makeStep,
  parseRecipeJson,
  persistCustomRecipes,
  reorderSteps,
  serializeRecipeJson,
  stripSecrets,
  validateSteps,
  workflowBatchConcurrency,
  workflowShareUrl,
  type WorkflowRecipe,
} from '../workflows'

function recipe(steps = [makeStep('compress'), makeStep('protect')]): WorkflowRecipe {
  return { id: 'r1', name: 'My recipe', steps }
}

describe('workflow validation', () => {
  it('accepts every built-in preset', () => {
    for (const preset of BUILTIN_RECIPES) {
      expect(validateSteps(preset.steps)).toBeNull()
    }
  })

  it('rejects empty, over-long and misplaced steps', () => {
    expect(validateSteps([])).toMatch(/at least one/)
    expect(
      validateSteps(Array.from({ length: MAX_WORKFLOW_STEPS + 1 }, () => makeStep('compress'))),
    ).toMatch(/at most 5/)
    expect(
      validateSteps([makeStep('compress'), makeStep('merge')]),
    ).toMatch(/Merge can only be the first/)
    expect(
      validateSteps([makeStep('protect'), makeStep('compress')]),
    ).toMatch(/Protect PDF must be the final/)
  })

  it('validates a target-size compression step', () => {
    const target = makeStep('compress')
    target.options = { target_kb: 200 }
    expect(validateSteps([target])).toBeNull()

    target.options = { target_kb: 5 }
    expect(validateSteps([target])).toMatch(/between 10 and 20480/)
  })

  it('requires watermark text but not a password until run', () => {
    expect(validateSteps([makeStep('watermark')])).toBeNull()
    expect(
      validateSteps([{ ...makeStep('watermark'), options: { text: '  ' } }]),
    ).toMatch(/Watermark needs some text/)
  })

  it('validates split_range and organize steps', () => {
    expect(validateSteps([makeStep('split_range'), makeStep('organize')])).toBeNull()
    expect(
      validateSteps([{ ...makeStep('split_range'), options: { pages: '  ' } }]),
    ).toMatch(/Extract Pages needs a page range/)
    expect(
      validateSteps([{ ...makeStep('organize'), options: { page_order: '' } }]),
    ).toMatch(/Organize Pages needs a page order/)
  })

  it('validates enhance_scan step defaults and options', () => {
    const step = makeStep('enhance_scan')
    expect(step.options).toEqual({
      mode: 'ocr_clean',
      deskew: true,
      remove_shadows: true,
      only_scanned_pages: true,
      dpi: 300,
    })
    expect(validateSteps([step, makeStep('compress')])).toBeNull()
    expect(
      validateSteps([{ ...step, options: { ...step.options, mode: 'invalid' } }]),
    ).toMatch(/Clean Scans mode/)
    expect(
      validateSteps([{ ...step, options: { ...step.options, dpi: 600 } }]),
    ).toMatch(/between 150 and 300 DPI/)
  })
})

describe('workflow sharing and persistence', () => {
  it('strips password options before sharing', () => {
    const shared = stripSecrets([
      { ...makeStep('unlock'), options: { password: 'secret' } },
      makeStep('compress'),
    ])
    expect(shared[0].options).toEqual({})
    expect(JSON.stringify(shared)).not.toContain('secret')
  })

  it('round-trips a hash without passwords', () => {
    const source = recipe([
      makeStep('compress'),
      { ...makeStep('protect'), options: { password: 'secret' } },
    ])
    const encoded = encodeWorkflowHash(source)
    expect(encoded).not.toContain('secret')

    const decoded = decodeWorkflowHash(`#r=${encoded}`)
    expect(decoded).not.toBeNull()
    expect(decoded?.name).toBe('My recipe')
    expect(decoded?.steps.map((step) => step.tool)).toEqual(['compress', 'protect'])
    expect(decoded?.steps[1].options).toEqual({})
  })

  it('ignores malformed hashes instead of throwing', () => {
    expect(decodeWorkflowHash('#nope')).toBeNull()
    expect(decodeWorkflowHash('#r=not-base64')).toBeNull()
    expect(decodeWorkflowHash(`#r=${btoa(JSON.stringify({ name: 'x', steps: 'no' }))}`)).toBeNull()
  })

  it('builds a share URL on the workflows path', () => {
    const url = workflowShareUrl(recipe(), 'https://example.test/workflows/')
    expect(url.startsWith('https://example.test/workflows/#r=')).toBe(true)
  })

  it('persists recipes without secrets and survives bad storage', () => {
    const saved = recipe()
    expect(persistCustomRecipes([saved])).toBe(true)
    expect(loadCustomRecipes().map((item) => item.name)).toEqual(['My recipe'])

    window.localStorage.setItem(WORKFLOW_STORAGE_KEY, '{not json')
    expect(loadCustomRecipes()).toEqual([])

    window.localStorage.setItem(
      WORKFLOW_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'x',
          name: 'leaky',
          steps: [{ tool: 'protect', options: { password: 'hunter2' } }],
        },
      ]),
    )
    expect(loadCustomRecipes()[0].steps[0].options).toEqual({})
  })

  it('cloneRecipe gives fresh ids without mutating the preset', () => {
    const preset = BUILTIN_RECIPES[0]
    const clone = cloneRecipe(preset)
    expect(clone.name).toBe(preset.name)
    expect(clone.steps[0].id).not.toBe(preset.steps[0].id)
    expect(preset.steps[0].id).toBe('b1-merge')
  })

  it('validates watermark color, opacity, rotation, and font_size bounds', () => {
    const valid = makeStep('watermark')
    expect(valid.options).toMatchObject({
      text: 'CONFIDENTIAL',
      color: 'gray',
      opacity: 0.3,
      rotation: 45,
      font_size: 48,
      pages: 'all',
    })
    expect(validateSteps([valid])).toBeNull()
    expect(
      validateSteps([{ ...valid, options: { ...valid.options, rotation: 360 } }]),
    ).toMatch(/rotation/i)
    expect(
      validateSteps([{ ...valid, options: { ...valid.options, font_size: 8 } }]),
    ).toMatch(/font size/i)
    expect(
      validateSteps([{ ...valid, options: { ...valid.options, opacity: 1.5 } }]),
    ).toMatch(/opacity/i)
    // Legacy recipes saved with opacity at/below the old 5% floor must keep importing:
    // validation matches the backend's 0..1 range (the percent slider is guidance only).
    expect(validateSteps([{ ...valid, options: { ...valid.options, opacity: 0 } }])).toBeNull()
    expect(validateSteps([{ ...valid, options: { ...valid.options, opacity: 0.02 } }])).toBeNull()
    expect(
      validateSteps([{ ...valid, options: { ...valid.options, opacity: -0.1 } }]),
    ).toMatch(/opacity/i)
    expect(
      validateSteps([{ ...valid, options: { ...valid.options, color: '  ' } }]),
    ).toMatch(/color/i)
  })

  it('serializes and parses recipe JSON without passwords', () => {
    const source = recipe([
      {
        ...makeStep('watermark'),
        // Numerics arrive as edited strings; export must normalize them to numbers.
        options: { text: 'DRAFT', color: 'red', opacity: '0.4', rotation: '30', font_size: '64', pages: '1-3' },
      },
      { ...makeStep('protect'), options: { password: 'top-secret' } },
    ])
    const json = serializeRecipeJson(source)
    expect(json).not.toContain('top-secret')

    const parsed = parseRecipeJson(json)
    expect(parsed.error).toBeNull()
    expect(parsed.recipe?.name).toBe('My recipe')
    expect(parsed.recipe?.steps.map((step) => step.tool)).toEqual(['watermark', 'protect'])
    expect(parsed.recipe?.steps[0].options).toEqual({
      text: 'DRAFT',
      color: 'red',
      opacity: 0.4,
      rotation: 30,
      font_size: 64,
      pages: '1-3',
    })
    expect(parsed.recipe?.steps[1].options).toEqual({})
  })

  it('rejects malformed or invalid workflow JSON with clear errors', () => {
    expect(parseRecipeJson('{not json').error).toMatch(/Invalid JSON/i)
    expect(parseRecipeJson('[]').error).toMatch(/expected a recipe object/i)
    expect(parseRecipeJson(JSON.stringify({ name: 'bad', steps: [] })).error).toMatch(/at least one/i)
    expect(
      parseRecipeJson(JSON.stringify({ name: 'bad', steps: [{ tool: 'nope', options: {} }] })).error,
    ).toMatch(/unknown tool/i)
    expect(
      parseRecipeJson(
        JSON.stringify({
          name: 'bad-order',
          steps: [
            { tool: 'compress', options: { level: 'medium' } },
            { tool: 'merge', options: {} },
          ],
        }),
      ).error,
    ).toMatch(/Merge can only be the first/i)
  })

  it('sets batch concurrency to 1 for every chain (all run in the 1-slot heavy lane)', () => {
    expect(workflowBatchConcurrency([makeStep('ocr')])).toBe(1)
    expect(workflowBatchConcurrency([makeStep('watermark'), makeStep('compress')])).toBe(1)
    expect(workflowBatchConcurrency([makeStep('watermark'), makeStep('rotate')])).toBe(1)
  })

  it('reorders steps while rejecting invalid Merge or Protect placements', () => {
    const a = makeStep('watermark')
    const b = makeStep('rotate')
    const reordered = reorderSteps([a, b], 0, 1)
    expect(reordered.error).toBeNull()
    expect(reordered.steps?.map((s) => s.tool)).toEqual(['rotate', 'watermark'])

    const mergeChain = [makeStep('merge'), makeStep('compress')]
    expect(reorderSteps(mergeChain, 0, 1).error).toMatch(/Merge can only be the first/i)

    const protectChain = [makeStep('compress'), makeStep('protect')]
    expect(reorderSteps(protectChain, 1, 0).error).toMatch(/Protect PDF must be the final/i)
  })
})
