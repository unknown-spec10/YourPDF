export type QuarterTurn = 0 | 90 | 180 | 270

export interface SourcePdf {
  id: string
  file: File
  label: string
}

export type OrganizerItem =
  | {
      uid: string
      kind: 'page'
      fileId: string
      page: number
      rotation: QuarterTurn
    }
  | {
      uid: string
      kind: 'blank'
      rotation: QuarterTurn
    }

export interface OmittedPage {
  fileId: string
  fileIndex: number
  label: string
  page: number
}

export function rotateTurn(current: QuarterTurn, delta: 90 | -90): QuarterTurn {
  return (((current + delta) % 360 + 360) % 360) as QuarterTurn
}

export function shortFileLabel(fileName: string): string {
  const stem = fileName.replace(/\.pdf$/i, '').trim() || 'Document'
  return stem.length > 14 ? `${stem.slice(0, 13)}…` : stem
}
