/**
 * Shared helpers for detecting OS file drags on window-level drag-and-drop listeners
 * while ignoring internal HTML5 DOM drags (page/file/bookmark/workflow reordering).
 */

export function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false
  if (Array.from(dataTransfer.types ?? []).includes('Files')) return true
  if (dataTransfer.files && dataTransfer.files.length > 0) return true
  return false
}

export function getDragFileCount(dataTransfer: DataTransfer | null | undefined): number {
  if (!dataTransfer) return 0
  const items = dataTransfer.items
  if (items && items.length > 0) {
    let fileItemCount = 0
    for (let index = 0; index < items.length; index += 1) {
      if (items[index]?.kind === 'file') fileItemCount += 1
    }
    return fileItemCount > 0 ? fileItemCount : items.length
  }
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return dataTransfer.files.length
  }
  return hasDraggedFiles(dataTransfer) ? 1 : 0
}

/**
 * Returns true when a window-level `dragleave` event indicates the pointer left the
 * browser viewport rather than moving between child elements inside the document.
 */
export function isWindowDragLeave(event: Pick<DragEvent, 'relatedTarget' | 'clientX' | 'clientY'>): boolean {
  return event.relatedTarget === null || (event.clientX === 0 && event.clientY === 0)
}
