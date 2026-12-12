import { describe, expect, it } from 'vitest'

import {
  buildCompareJson,
  buildCompareMarkdown,
  type CompareResponse,
} from '@/lib/compareExport'

const sampleResult: CompareResponse = {
  recommended_mode: 'text',
  page_count_a: 2,
  page_count_b: 3,
  total_pairs: 3,
  page_offset: 0,
  page_limit: 50,
  has_more: false,
  timed_out: false,
  truncated: false,
  summary: {
    added: 4,
    removed: 2,
    inserted_pages: 1,
    deleted_pages: 0,
  },
  pairs: [
    { page_a: 0, page_b: 0, status: 'same', diffs_a: [], diffs_b: [], changes: [] },
    {
      page_a: 1,
      page_b: 1,
      status: 'changed',
      diffs_a: [[0.1, 0.2, 0.3, 0.24]],
      diffs_b: [[0.1, 0.2, 0.4, 0.24]],
      changes: [
        { kind: 'removed', text: 'Net 30 days', page_a: 1, page_b: 1, rect_index: 0 },
        { kind: 'added', text: 'Net 45 days payment term', page_a: 1, page_b: 1, rect_index: 0 },
      ],
    },
    { page_a: null, page_b: 2, status: 'inserted', diffs_a: [], diffs_b: [], changes: [] },
  ],
}

describe('compareExport', () => {
  it('builds a Markdown summary with file names, counts, and per-page changes', () => {
    const md = buildCompareMarkdown(sampleResult, 'contract_v1.pdf', 'contract_v2.pdf')

    expect(md).toContain('# PDF Comparison Summary')
    expect(md).toContain('**Original PDF:** contract_v1.pdf')
    expect(md).toContain('**Modified PDF:** contract_v2.pdf')
    expect(md).toContain('**Added words:** 4')
    expect(md).toContain('**Removed words:** 2')
    expect(md).toContain('### Page 2 vs Page 2')
    expect(md).toContain('- **- Removed:** Net 30 days')
    expect(md).toContain('- **+ Added:** Net 45 days payment term')
    expect(md).toContain('### Page 3 (Inserted in Modified)')
    expect(md).toContain('Page added in Modified PDF.')
  })

  it('notes partial page windows in Markdown when has_more is true', () => {
    const md = buildCompareMarkdown(
      { ...sampleResult, has_more: true, total_pairs: 120 },
      'contract_v1.pdf',
      'contract_v2.pdf',
    )
    expect(md).toContain('Only the first 50 of 120 aligned page pairs are included in this export')
  })

  it('builds valid JSON containing file names, aggregate counts, and all returned changes', () => {
    const raw = buildCompareJson(sampleResult, 'contract_v1.pdf', 'contract_v2.pdf')
    const parsed = JSON.parse(raw)

    expect(parsed.original_file).toBe('contract_v1.pdf')
    expect(parsed.modified_file).toBe('contract_v2.pdf')
    expect(parsed.summary).toEqual(sampleResult.summary)
    expect(parsed.pairs).toHaveLength(3)
    expect(parsed.pairs[1].changes).toEqual(sampleResult.pairs[1].changes)
  })
})
