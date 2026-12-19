import { describe, expect, it } from 'vitest'

import {
  BUILTIN_RECIPES,
  MAX_WORKFLOW_STEPS,
  REPAIR_MODE_OPTIONS,
  WORKFLOW_STORAGE_KEY,
  cloneRecipe,
  decodeWorkflowHashResult,
  encodeWorkflowHash,
  loadCustomRecipes,
  makeStep,
  parseRecipeJson,
  persistCustomRecipes,
  reorderSteps,
  serializeRecipeJson,
  stripSecrets,
  validateSteps,
  validateStepsDetailed,
  workflowBatchConcurrency,
  workflowShareUrl,
  type WorkflowOptionValue,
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

    const decoded = decodeWorkflowHashResult(`#r=${encoded}`).recipe
    expect(decoded).not.toBeNull()
    expect(decoded?.name).toBe('My recipe')
    expect(decoded?.steps.map((step) => step.tool)).toEqual(['compress', 'protect'])
    expect(decoded?.steps[1].options).toEqual({})
  })

  it('ignores malformed hashes instead of throwing', () => {
    expect(decodeWorkflowHashResult('#nope').recipe).toBeNull()
    expect(decodeWorkflowHashResult('#r=not-base64').recipe).toBeNull()
    expect(
      decodeWorkflowHashResult(`#r=${btoa(JSON.stringify({ name: 'x', steps: 'no' }))}`).recipe,
    ).toBeNull()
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
    ).toBe('Watermark opacity must be between 0% and 100%.')
    // Legacy recipes saved with opacity at/below the old 5% floor must keep importing:
    // validation matches the backend's 0..1 range (the percent slider is guidance only).
    expect(validateSteps([{ ...valid, options: { ...valid.options, opacity: 0 } }])).toBeNull()
    expect(validateSteps([{ ...valid, options: { ...valid.options, opacity: 0.02 } }])).toBeNull()
    expect(
      validateSteps([{ ...valid, options: { ...valid.options, opacity: -0.1 } }]),
    ).toBe('Watermark opacity must be between 0% and 100%.')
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

  it('strips password and owner_password while retaining permissions_flag and non-secret options', () => {
    const full = recipe([
      {
        ...makeStep('watermark'),
        options: {
          text: 'INTERNAL',
          color: 'blue',
          opacity: '0.25',
          rotation: '30',
          font_size: '36',
          pages: '1-2',
          position: 'top-left',
          tile: true,
          layer: 'below',
        },
      },
      {
        ...makeStep('page_numbers'),
        options: {
          position: 'bottom-right',
          page_mode: 'facing',
          pages: 'all',
          skip_first: '1',
          start_number: '2',
          format_template: '{n} / {total}',
          font_name: 'Courier-Bold',
          font_size: '12',
          color: 'dark-blue',
          margin: '42',
        },
      },
      {
        ...makeStep('ocr'),
        options: {
          language: 'eng',
          preprocess: true,
          ocr_mode: 'skip',
          mode: 'bw_print',
          deskew: true,
          remove_shadows: false,
          only_scanned_pages: true,
          dpi: '200',
        },
      },
      {
        ...makeStep('protect'),
        options: {
          password: 'open-secret',
          owner_password: 'owner-secret',
          permissions_flag: 4,
        },
      },
    ])

    const stripped = stripSecrets(full.steps)
    expect(stripped[3].options).toEqual({ permissions_flag: 4 })
    expect(JSON.stringify(stripped)).not.toContain('open-secret')
    expect(JSON.stringify(stripped)).not.toContain('owner-secret')

    const json = serializeRecipeJson(full)
    expect(json).not.toContain('open-secret')
    expect(json).not.toContain('owner-secret')
    const parsed = parseRecipeJson(json)
    expect(parsed.error).toBeNull()
    expect(parsed.recipe?.steps[0].options).toMatchObject({
      position: 'top-left',
      tile: true,
      layer: 'below',
    })
    expect(parsed.recipe?.steps[1].options).toEqual({
      position: 'bottom-right',
      page_mode: 'facing',
      pages: 'all',
      skip_first: 1,
      start_number: 2,
      format_template: '{n} / {total}',
      font_name: 'Courier-Bold',
      font_size: 12,
      color: 'dark-blue',
      margin: 42,
    })
    expect(parsed.recipe?.steps[2].options).toMatchObject({
      mode: 'bw_print',
      remove_shadows: false,
      dpi: 200,
    })
    expect(parsed.recipe?.steps[3].options).toEqual({ permissions_flag: 4 })

    const encoded = encodeWorkflowHash(full)
    expect(encoded).not.toContain('open-secret')
    expect(encoded).not.toContain('owner-secret')
    const decoded = decodeWorkflowHashResult(`#r=${encoded}`).recipe
    expect(decoded).not.toBeNull()
    expect(decoded?.steps[3].options).toEqual({ permissions_flag: 4 })
  })

  it('rejects conflicting OCR preprocess and non-skip ocr_mode in validation, JSON import, and hash decode', () => {
    for (const ocrMode of ['redo', 'force'] as const) {
      const conflictingStep = {
        ...makeStep('ocr'),
        options: { language: 'eng', preprocess: true, ocr_mode: ocrMode },
      }
      expect(validateSteps([conflictingStep])).toMatch(/Skip text/i)

      const json = JSON.stringify({
        name: 'Conflict',
        steps: [{ tool: 'ocr', options: { language: 'eng', preprocess: true, ocr_mode: ocrMode } }],
      })
      const parsed = parseRecipeJson(json)
      expect(parsed.recipe).toBeNull()
      expect(parsed.error).toMatch(/Skip text/i)

      const rawHash = btoa(
        JSON.stringify({
          id: 'bad',
          name: 'Conflict',
          steps: [{ tool: 'ocr', options: { language: 'eng', preprocess: true, ocr_mode: ocrMode } }],
        }),
      )
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
      expect(decodeWorkflowHashResult(`#r=${rawHash}`).recipe).toBeNull()
    }
  })

  it('validates new watermark, page_numbers, protect, and ocr cleanup bounds', () => {
    expect(
      validateSteps([{ ...makeStep('watermark'), options: { text: 'X', position: 'bad' } }]),
    ).toMatch(/position/i)
    expect(
      validateSteps([{ ...makeStep('watermark'), options: { text: 'X', layer: 'middle' } }]),
    ).toMatch(/layer/i)
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { page_mode: 'booklet' } }]),
    ).toMatch(/page mode/i)
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { font_size: 4 } }]),
    ).toMatch(/font size/i)
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { margin: 200 } }]),
    ).toMatch(/margin/i)
    expect(
      validateSteps([{ ...makeStep('protect'), options: { permissions_flag: -1 } }]),
    ).toMatch(/permissions/i)
    expect(
      validateSteps([{ ...makeStep('ocr'), options: { language: 'eng', dpi: 600 } }]),
    ).toMatch(/DPI/i)
    // skip_first mirrors the backend cap (1,000,000) instead of failing only at run time
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { skip_first: 1_000_000 } }]),
    ).toBeNull()
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { skip_first: 1_000_001 } }]),
    ).toMatch(/skip first/i)
    expect(
      validateSteps([
        {
          ...makeStep('page_numbers'),
          options: {
            slots: { 'top-left': 'Case #42', 'bottom-right': '{bates}' },
            bates_prefix: 'DISC-',
            bates_digits: 6,
            date_format: 'YYYY-MM-DD',
          },
        },
      ]),
    ).toBeNull()
    expect(
      validateSteps([
        { ...makeStep('page_numbers'), options: { slots: { 'middle-center': 'Nope' } } },
      ]),
    ).toMatch(/zone/i)
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { slots: {} } }]),
    ).toMatch(/at least one/i)
    expect(
      validateSteps([
        { ...makeStep('page_numbers'), options: { slots: { 'top-left': 'X'.repeat(121) } } },
      ]),
    ).toMatch(/120/i)
    expect(
      validateSteps([
        { ...makeStep('page_numbers'), options: { bates_prefix: 'P'.repeat(41) } },
      ]),
    ).toMatch(/Bates prefix/i)
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { bates_digits: 11 } }]),
    ).toMatch(/Bates digits/i)
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { date_format: '%Q' } }]),
    ).toMatch(/date format/i)
    // a JSON bool is not a numeric permissions flag on either layer
    expect(
      validateSteps([
        {
          ...makeStep('protect'),
          options: { password: 'pw', permissions_flag: true as unknown as number },
        },
      ]),
    ).toMatch(/permissions/i)
    // JSON booleans must be rejected for numeric options across watermark and page_numbers.
    // Include the fields whose ranges otherwise accept Number(true)=1 / Number(false)=0.
    for (const boolVal of [true, false]) {
      for (const [options, pattern] of [
        [{ text: 'X', font_size: boolVal }, /font size/i],
        [{ text: 'X', opacity: boolVal }, /opacity/i],
        [{ text: 'X', rotation: boolVal }, /rotation/i],
      ] as const) {
        expect(
          validateSteps([
            {
              ...makeStep('watermark'),
              options: options as Record<string, WorkflowOptionValue>,
            },
          ]),
        ).toMatch(pattern)
      }
      for (const [options, pattern] of [
        [{ font_size: boolVal }, /font size/i],
        [{ margin: boolVal }, /margin/i],
        [{ skip_first: boolVal }, /skip first/i],
        [{ start_number: boolVal }, /start number/i],
        [{ bates_digits: boolVal }, /Bates digits/i],
      ] as const) {
        expect(
          validateSteps([
            {
              ...makeStep('page_numbers'),
              options: options as Record<string, WorkflowOptionValue>,
            },
          ]),
        ).toMatch(pattern)
      }
    }
  })

  it('validates nup layout options with plain-language messages', () => {
    expect(
      validateSteps([{ ...makeStep('nup'), options: { pages_per_sheet: 5 } }]),
    ).toMatch(/2, 4, 6, 9, or 16/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { paper_size: 'tabloid' } }]),
    ).toMatch(/A4, Letter, A3, or Auto/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { orientation: 'diagonal' } }]),
    ).toMatch(/Auto, Portrait, or Landscape/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { order: 'btt' } }]),
    ).toMatch(/Left to right, Right to left, or Top to bottom/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { margin: -1 } }]),
    ).toMatch(/Margin must be between 0 and 300 pt/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { spacing: 301 } }]),
    ).toMatch(/Spacing must be between 0 and 300 pt/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { border: 'yes' as unknown as boolean } }]),
    ).toMatch(/on or off/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { border_color: 'purple' } }]),
    ).toMatch(/Gray, Black, Blue, or Red/)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { pages: 'abc' } }]),
    ).toMatch(/Could not parse 'abc'/i)
    expect(
      validateSteps([{ ...makeStep('nup'), options: { pages: '-2' } }]),
    ).toMatch(/Could not parse/i)
    // Combined sheet geometry checks for fixed paper sizes
    expect(
      validateSteps([
        {
          ...makeStep('nup'),
          options: { pages_per_sheet: 4, paper_size: 'a4', margin: 250, spacing: 100 },
        },
      ]),
    ).toMatch(/no space for pages/i)
    expect(
      validateSteps([
        {
          ...makeStep('nup'),
          options: { pages_per_sheet: 4, paper_size: 'letter', margin: 260, spacing: 100 },
        },
      ]),
    ).toMatch(/no space for pages/i)
    expect(
      validateSteps([
        {
          ...makeStep('nup'),
          options: { pages_per_sheet: 16, paper_size: 'a3', margin: 250, spacing: 120 },
        },
      ]),
    ).toMatch(/no space for pages/i)
    // paper_size: "auto" must not be rejected solely on default A4 dimensions
    expect(
      validateSteps([
        {
          ...makeStep('nup'),
          options: { pages_per_sheet: 4, paper_size: 'auto', margin: 250, spacing: 100 },
        },
      ]),
    ).toBeNull()
  })

  it('validates resize page options with plain-language messages', () => {
    expect(validateSteps([makeStep('resize')])).toBeNull()
    expect(
      validateSteps([
        { ...makeStep('resize'), options: { paper_size: 'custom', width: 200, height: 250, unit: 'mm' } },
      ]),
    ).toBeNull()
    expect(
      validateSteps([{ ...makeStep('resize'), options: { paper_size: 'tabloid' } }]),
    ).toMatch(/A4, Letter, Legal, A3, A5, or Custom/)
    expect(
      validateSteps([{ ...makeStep('resize'), options: { orientation: 'diagonal' } }]),
    ).toMatch(/Auto, Portrait, or Landscape/)
    expect(
      validateSteps([{ ...makeStep('resize'), options: { scale_mode: 'stretch' } }]),
    ).toMatch(/fit, fill, or center/)
    expect(
      validateSteps([{ ...makeStep('resize'), options: { margin: 301 } }]),
    ).toMatch(/Margin must be between 0 and 300 pt/)
    expect(
      validateSteps([{ ...makeStep('resize'), options: { paper_size: 'a5', margin: 220 } }]),
    ).toMatch(/no drawable area/i)
    expect(
      validateSteps([{ ...makeStep('resize'), options: { paper_size: 'custom', width: 0, height: 200 } }]),
    ).toMatch(/positive number/i)
  })

  it('accepts legacy position-only page_numbers and password-only protect recipes', () => {
    expect(
      validateSteps([{ ...makeStep('page_numbers'), options: { position: 'top-right' } }]),
    ).toBeNull()
    expect(
      validateSteps([{ ...makeStep('protect'), options: { password: 'legacy-pw' } }]),
    ).toBeNull()
  })

  it('returns per-step field error maps from validateStepsDetailed and enforces page-range syntax', () => {
    const split = { ...makeStep('split_range'), id: 's1', options: { pages: '5-2' } }
    const wm = { ...makeStep('watermark'), id: 's2', options: { text: 'DRAFT', pages: '-3' } }
    const nums = { ...makeStep('page_numbers'), id: 's3', options: { pages: 'abc' } }

    const result = validateStepsDetailed([split, wm, nums])
    expect(result.workflowError).toBeNull()
    expect(result.stepErrors['s1']?.pages).toBe("Start page exceeds end page in '5-2'.")
    expect(result.stepErrors['s2']).toBeUndefined()
    expect(result.stepErrors['s3']?.pages).toMatch(/could not parse 'abc'/i)
    expect(Object.keys(result.stepErrors)).toEqual(['s1', 's3'])
    expect(result.firstError).toBe(result.stepErrors['s1']?.pages)
    expect(validateSteps([split, wm, nums])).toBe(result.firstError)

    // Open-start '-3' is rejected on split_range and organize, accepted on watermark and page_numbers
    expect(
      validateStepsDetailed([{ ...makeStep('split_range'), id: 'a', options: { pages: '-3' } }])
        .stepErrors['a']?.pages,
    ).toBeTruthy()
    expect(
      validateStepsDetailed([{ ...makeStep('organize'), id: 'b', options: { page_order: '-3' } }])
        .stepErrors['b']?.page_order,
    ).toBeTruthy()
    expect(
      validateStepsDetailed([{ ...makeStep('page_numbers'), id: 'c', options: { pages: '-3' } }])
        .firstError,
    ).toBeNull()
  })

  it('validates unlock and protect passwords only when includePasswords is true', () => {
    const unlock = { ...makeStep('unlock'), id: 'u1', options: {} }
    const protect = {
      ...makeStep('protect'),
      id: 'p1',
      options: { password: 'same', owner_password: 'same' },
    }

    // Saved/shared recipes never require passwords
    expect(validateSteps([unlock])).toBeNull()
    expect(validateStepsDetailed([unlock]).firstError).toBeNull()

    // Live run validation flags missing unlock password and matching protect passwords
    const unlockRes = validateStepsDetailed([unlock], { includePasswords: true })
    expect(unlockRes.stepErrors['u1']?.password).toBe('Unlock needs a password.')

    const protectRes = validateStepsDetailed([protect], { includePasswords: true })
    expect(protectRes.stepErrors['p1']?.owner_password).toBe(
      'Open password and permissions password must be different.',
    )

    const restrictedNoOwner = {
      ...makeStep('protect'),
      id: 'p2',
      options: { password: 'open', permissions_flag: 0 },
    }
    const restrictedRes = validateStepsDetailed([restrictedNoOwner], { includePasswords: true })
    expect(restrictedRes.stepErrors['p2']?.owner_password).toBe(
      'Protect needs a permissions password when restricting permissions.',
    )
  })

  it('validates repair, crop, metadata, compress flags, and rotate page_rotations', () => {
    // Repair
    expect(REPAIR_MODE_OPTIONS.find((opt) => opt.value === 'deep')?.label).toBe('Deep rebuild')
    expect(validateSteps([makeStep('repair')])).toBeNull()
    expect(
      validateSteps([{ ...makeStep('repair'), options: { mode: 'magic' } }]),
    ).toMatch(/repair mode/i)

    // Crop
    expect(validateSteps([makeStep('crop')])).toBeNull()
    expect(
      validateSteps([{ ...makeStep('crop'), options: { x0: 0.6, x1: 0.5, y0: 0, y1: 1 } }]),
    ).toBe('Left and right margins must total less than 100%.')
    expect(
      validateSteps([{ ...makeStep('crop'), options: { x0: 0, x1: 1, y0: 0.5, y1: 0.5 } }]),
    ).toBe('Top and bottom margins must total less than 100%.')

    // Metadata edit & scrub
    expect(validateSteps([makeStep('metadata')])).toBeNull()
    expect(
      validateSteps([{ ...makeStep('metadata'), options: { mode: 'edit', standard_fields: { title: 'Spec' } } }]),
    ).toBeNull()
    expect(
      validateSteps([{ ...makeStep('metadata'), options: { mode: 'bad' } }]),
    ).toMatch(/metadata mode/i)

    // Compress grayscale & linearize
    expect(
      validateSteps([{ ...makeStep('compress'), options: { level: 'high', grayscale: true, linearize: true } }]),
    ).toBeNull()

    // Rotate per-page overrides
    expect(
      validateSteps([{ ...makeStep('rotate'), options: { page_rotations: { '1': 90, '2': -45 } } }]),
    ).toBeNull()
    expect(
      validateSteps([{ ...makeStep('rotate'), options: { page_rotations: { '0': 90 } } }]),
    ).toMatch(/invalid page number/i)
    expect(
      validateSteps([{ ...makeStep('rotate'), options: { page_rotations: { '1': 0 } } }]),
    ).toMatch(/non-zero/i)
  })

  it('distinguishes custom metadata key length limits from invalid characters', () => {
    const step = {
      ...makeStep('metadata'),
      options: {
        mode: 'edit',
        custom_fields: { ['K'.repeat(129)]: 'value' },
      },
    }
    expect(validateSteps([step])).toMatch(/128 characters or fewer/i)
    expect(
      validateSteps([
        {
          ...step,
          options: { ...step.options, custom_fields: { 'bad key': 'value' } },
        },
      ]),
    ).toMatch(/standard letters, numbers/i)
  })

  it('validates watermark font_name, hex colors, and image mode with/without stepAssets', () => {
    const textStep = {
      ...makeStep('watermark'),
      options: {
        text: 'APPROVED',
        font_name: 'Times-Bold',
        color: '#FF5500',
        opacity: 0.35,
        rotation: 30,
        font_size: 40,
        pages: 'all',
      },
    }
    expect(validateSteps([textStep])).toBeNull()
    expect(
      validateSteps([{ ...textStep, options: { ...textStep.options, color: '#0F8' } }]),
    ).toBeNull()
    expect(
      validateSteps([{ ...textStep, options: { ...textStep.options, color: '#ZZZZZZ' } }]),
    ).toMatch(/preset or #RGB/i)
    expect(
      validateSteps([{ ...textStep, options: { ...textStep.options, font_name: 'ComicSans' } }]),
    ).toMatch(/font/i)

    const imgStep = {
      ...makeStep('watermark'),
      id: 'wm-img',
      options: {
        watermark_mode: 'image',
        image_scale: 0.25,
        opacity: 0.3,
        rotation: 0,
        pages: 'all',
      },
    }
    // Saved/shared recipes without stepAssets validate cleanly (re-attach on load)
    expect(validateSteps([imgStep])).toBeNull()
    // Live run with stepAssets requires an attached image file
    const missingAsset = validateStepsDetailed([imgStep], { includePasswords: true, stepAssets: {} })
    expect(missingAsset.stepErrors['wm-img']?.image).toMatch(/attach a .*watermark image/i)

    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'stamp.png', {
      type: 'image/png',
    })
    const withAsset = validateStepsDetailed([imgStep], {
      includePasswords: true,
      stepAssets: { 'wm-img': png },
    })
    expect(withAsset.firstError).toBeNull()
  })

  it('excludes watermark image asset keys from stripSecrets, URL hashes, JSON exports, and localStorage', () => {
    const imgRecipe = recipe([
      {
        ...makeStep('watermark'),
        options: {
          watermark_mode: 'image',
          asset_key: 'watermark_0',
          image_scale: 0.3,
          opacity: 0.4,
          rotation: 0,
          pages: 'all',
        },
      },
      {
        ...makeStep('compress'),
        options: { level: 'high', grayscale: true, linearize: true },
      },
      {
        ...makeStep('metadata'),
        options: { mode: 'scrub' },
      },
    ])

    const stripped = stripSecrets(imgRecipe.steps)
    expect(stripped[0].options.asset_key).toBeUndefined()
    expect(stripped[0].options.watermark_mode).toBe('image')
    expect(stripped[0].options.image_scale).toBe(0.3)

    const encoded = encodeWorkflowHash(imgRecipe)
    const decoded = decodeWorkflowHashResult(`#r=${encoded}`).recipe
    expect(decoded).not.toBeNull()
    expect(decoded?.steps[0].options.watermark_mode).toBe('image')
    expect(decoded?.steps[0].options.asset_key).toBeUndefined()
    expect(decoded?.steps[1].options).toMatchObject({ level: 'high', grayscale: true, linearize: true })
    expect(decoded?.steps[2].options).toMatchObject({ mode: 'scrub' })

    const json = serializeRecipeJson(imgRecipe)
    expect(json).not.toContain('watermark_0')
    const parsed = parseRecipeJson(json)
    expect(parsed.error).toBeNull()
    expect(parsed.recipe?.steps[0].options.watermark_mode).toBe('image')
    expect(parsed.recipe?.steps[0].options.asset_key).toBeUndefined()

    expect(persistCustomRecipes([imgRecipe])).toBe(true)
    const loaded = loadCustomRecipes()
    expect(loaded[0].steps[0].options.watermark_mode).toBe('image')
    expect(loaded[0].steps[0].options.asset_key).toBeUndefined()
  })
})
