type PdfjsModule = typeof import('pdfjs-dist')

// PDF.js is ~440 KB. Pages import helpers/hooks at first paint, so the library is fetched
// only when a file actually has to be parsed. The promise is cached: two files, or two
// components, share one load.
let pdfjsPromise: Promise<PdfjsModule> | null = null

export function loadPdfjs(): Promise<PdfjsModule> {
  pdfjsPromise ??= import('pdfjs-dist')
    .then((module) => {
      // Same worker URL as `lib/pdfjs`; set here so this chunk stays self-contained.
      module.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'
      return module
    })
    .catch((err) => {
      pdfjsPromise = null
      throw err
    })
  return pdfjsPromise
}
