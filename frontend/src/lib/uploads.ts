import type { Accept } from 'react-dropzone'

/**
 * The raster formats the API decodes with Pillow.
 *
 * Do not use `'image/*'`: it also matches HEIC/AVIF, which the server refuses by extension,
 * so the picker would accept a file the request is guaranteed to reject with a 400.
 */
export const IMAGE_ACCEPT: Accept = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
}

/** Convert-image additionally accepts the other formats `convert_image_task` supports. */
export const CONVERT_IMAGE_ACCEPT: Accept = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/bmp': ['.bmp'],
  'image/tiff': ['.tif', '.tiff'],
  'image/gif': ['.gif'],
  'image/svg+xml': ['.svg'],
}

/**
 * Images-to-PDF takes exactly what the backend's images-to-pdf route allows
 * (`routers/pdf.py`: .png/.jpg/.jpeg/.webp/.bmp/.tif/.tiff/.gif). Keep this in sync with that
 * list: offering a format the API rejects is a guaranteed 400 after the upload.
 */
export const IMAGES_TO_PDF_ACCEPT: Accept = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'image/bmp': ['.bmp'],
  'image/tiff': ['.tif', '.tiff'],
  'image/gif': ['.gif'],
}
