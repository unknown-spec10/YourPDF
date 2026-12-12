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
  persistCustomRecipes,
  stripSecrets,
  validateSteps,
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
})
