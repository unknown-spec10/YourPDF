import type { Accept } from 'react-dropzone'

/**
 * The raster formats the API decodes with Pillow (including HEIC/HEIF via pillow-heif and AVIF).
 *
 * Keep these maps in exact sync with the backend allowlists (enforced by `uploads.test.ts`).
 */
export const IMAGE_ACCEPT: Accept = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/heic': ['.heic'],
  'image/heif': ['.heif'],
  'image/avif': ['.avif'],
}

/** Compress-image accepts standard raster formats plus static and animated GIF. */
export const COMPRESS_IMAGE_ACCEPT: Accept = {
  ...IMAGE_ACCEPT,
  'image/gif': ['.gif'],
}

/** Convert-image additionally accepts the other formats `convert_image_task` supports. */
export const CONVERT_IMAGE_ACCEPT: Accept = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/heic': ['.heic'],
  'image/heif': ['.heif'],
  'image/avif': ['.avif'],
  'image/bmp': ['.bmp'],
  'image/tiff': ['.tif', '.tiff'],
  'image/gif': ['.gif'],
  'image/svg+xml': ['.svg'],
}

/**
 * Images-to-PDF takes exactly what the backend's images-to-pdf route allows
 * (`routers/pdf.py`: .png/.jpg/.jpeg/.webp/.heic/.heif/.avif/.bmp/.tif/.tiff/.gif). Keep this
 * in sync with that list: offering a format the API rejects is a guaranteed 400 after the upload.
 */
export const IMAGES_TO_PDF_ACCEPT: Accept = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'image/heic': ['.heic'],
  'image/heif': ['.heif'],
  'image/avif': ['.avif'],
  'image/bmp': ['.bmp'],
  'image/tiff': ['.tif', '.tiff'],
  'image/gif': ['.gif'],
}
