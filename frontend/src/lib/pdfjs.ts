import { GlobalWorkerOptions } from 'pdfjs-dist'

/**
 * One place to point PDF.js at the worker.
 *
 * `scripts/copy-pdf-worker.mjs` copies the worker from `node_modules` into `public/` after
 * install. Both the inline canvas viewer and the result lightbox must use the same worker URL;
 * keeping the assignment here means a page that only opens the lightbox still gets it.
 */
GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'
