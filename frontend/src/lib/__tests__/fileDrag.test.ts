import { describe, expect, it } from 'vitest'

import { getDragFileCount, hasDraggedFiles, isWindowDragLeave } from '../fileDrag'

function makeTransfer(overrides: Partial<DataTransfer>): DataTransfer {
  return overrides as unknown as DataTransfer
}

describe('fileDrag helpers', () => {
  it('detects OS file drags via types or files and ignores internal DOM drags', () => {
    expect(hasDraggedFiles(null)).toBe(false)
    expect(hasDraggedFiles(undefined)).toBe(false)
    expect(hasDraggedFiles(makeTransfer({ types: ['text/plain'] }))).toBe(false)
    expect(hasDraggedFiles(makeTransfer({ types: ['text/html', 'text/uri-list'] }))).toBe(false)

    expect(hasDraggedFiles(makeTransfer({ types: ['Files'] }))).toBe(true)
    const pdf = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })
    expect(
      hasDraggedFiles(
        makeTransfer({
          types: [],
          files: [pdf] as unknown as FileList,
        }),
      ),
    ).toBe(true)
  })

  it('counts dragged files from items, files, or Files type fallback', () => {
    expect(getDragFileCount(null)).toBe(0)
    expect(getDragFileCount(makeTransfer({ types: ['text/plain'] }))).toBe(0)
    expect(getDragFileCount(makeTransfer({ types: ['Files'] }))).toBe(1)

    const items = [
      { kind: 'file', type: 'application/pdf' },
      { kind: 'string', type: 'text/plain' },
      { kind: 'file', type: 'application/pdf' },
    ] as unknown as DataTransferItemList
    expect(getDragFileCount(makeTransfer({ items, types: ['Files'] }))).toBe(2)

    const files = [
      new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'b.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'c.pdf', { type: 'application/pdf' }),
    ] as unknown as FileList
    expect(getDragFileCount(makeTransfer({ files, types: ['Files'] }))).toBe(3)
  })

  it('detects window dragleave only when pointer exits the viewport', () => {
    const insideNode = document.createElement('div')
    expect(isWindowDragLeave({ relatedTarget: insideNode, clientX: 120, clientY: 80 })).toBe(false)
    expect(isWindowDragLeave({ relatedTarget: null, clientX: 120, clientY: 80 })).toBe(true)
    expect(isWindowDragLeave({ relatedTarget: insideNode, clientX: 0, clientY: 0 })).toBe(true)
  })
})
