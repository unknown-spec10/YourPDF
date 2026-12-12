export type PairStatus = 'same' | 'changed' | 'inserted' | 'deleted'
export type ChangeKind = 'added' | 'removed'

export interface CompareChange {
  kind: ChangeKind
  text: string
  page_a: number | null
  page_b: number | null
  rect_index: number
}

export interface ComparePair {
  page_a: number | null
  page_b: number | null
  status: PairStatus
  diffs_a: number[][]
  diffs_b: number[][]
  changes?: CompareChange[]
}

export interface CompareSummary {
  added: number
  removed: number
  inserted_pages: number
  deleted_pages: number
}

export interface CompareResponse {
  recommended_mode: 'text' | 'visual'
  page_count_a: number
  page_count_b: number
  total_pairs: number
  page_offset: number
  page_limit: number
  has_more: boolean
  timed_out: boolean
  truncated: boolean
  summary: CompareSummary
  pairs: ComparePair[]
}

function pairHeading(pair: ComparePair): string {
  if (pair.page_a != null && pair.page_b != null) {
    return `Page ${pair.page_a + 1} vs Page ${pair.page_b + 1}`
  }
  if (pair.page_b != null) {
    return `Page ${pair.page_b + 1} (Inserted in Modified)`
  }
  if (pair.page_a != null) {
    return `Page ${pair.page_a + 1} (Deleted from Original)`
  }
  return 'Unmatched page'
}

export function buildCompareMarkdown(
  result: CompareResponse,
  fileAName: string,
  fileBName: string,
): string {
  const lines: string[] = [
    '# PDF Comparison Summary',
    '',
    `- **Original PDF:** ${fileAName}`,
    `- **Modified PDF:** ${fileBName}`,
    `- **Pages:** ${result.page_count_a} original / ${result.page_count_b} modified (${result.total_pairs} aligned page pairs)`,
    `- **Added words:** ${result.summary.added}`,
    `- **Removed words:** ${result.summary.removed}`,
    `- **Inserted pages:** ${result.summary.inserted_pages}`,
    `- **Deleted pages:** ${result.summary.deleted_pages}`,
  ]

  if (result.truncated) {
    lines.push('- **Note:** Some change highlights or snippets were omitted due to payload limits.')
  }
  if (result.timed_out) {
    lines.push('- **Note:** Comparison stopped early; showing partial results.')
  }
  if (result.has_more) {
    lines.push(
      `- **Note:** Only the first ${result.page_limit} of ${result.total_pairs} aligned page pairs are included in this export; more pages were compared on the server.`,
    )
  }

  lines.push('', '## Changes by Page', '')

  let emittedSections = 0
  for (const pair of result.pairs) {
    const changes = pair.changes ?? []
    if (pair.status === 'same' && changes.length === 0) {
      continue
    }
    emittedSections += 1
    lines.push(`### ${pairHeading(pair)}`)
    if (pair.status === 'inserted') {
      lines.push('- Page added in Modified PDF.')
    } else if (pair.status === 'deleted') {
      lines.push('- Page removed from Original PDF.')
    } else if (changes.length === 0) {
      lines.push('- Text changes detected (snippets unavailable).')
    } else {
      for (const change of changes) {
        const prefix = change.kind === 'added' ? '+ Added' : '- Removed'
        const snippet = change.text.replace(/\r?\n/g, ' ').trim() || '(empty)'
        lines.push(`- **${prefix}:** ${snippet}`)
      }
    }
    lines.push('')
  }

  if (emittedSections === 0) {
    lines.push('No text changes in this page window.', '')
  }

  return lines.join('\n')
}

export function buildCompareJson(
  result: CompareResponse,
  fileAName: string,
  fileBName: string,
): string {
  const payload = {
    original_file: fileAName,
    modified_file: fileBName,
    page_count_a: result.page_count_a,
    page_count_b: result.page_count_b,
    total_pairs: result.total_pairs,
    page_offset: result.page_offset,
    page_limit: result.page_limit,
    has_more: result.has_more,
    timed_out: result.timed_out,
    truncated: result.truncated,
    summary: result.summary,
    pairs: result.pairs.map((pair) => ({
      page_a: pair.page_a,
      page_b: pair.page_b,
      status: pair.status,
      changes: pair.changes ?? [],
    })),
  }
  return JSON.stringify(payload, null, 2)
}

export function triggerBrowserDownload(url: string, filename: string): void {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

export function downloadTextFile(content: string, mimeType: string, filename: string): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  try {
    triggerBrowserDownload(url, filename)
  } finally {
    // Defer revocation: revoking synchronously after click() is racy in
    // Firefox/Safari, where the download may read the blob lazily.
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
