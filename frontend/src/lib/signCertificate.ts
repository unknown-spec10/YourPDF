export {
  VERIFY_SIGNATURES_ENDPOINT,
  formatUtcDate,
  formatUtcTimestamp,
  verifyPdfSignatures,
  type SignatureVerificationItem,
  type SignatureVerificationReport,
} from '@/lib/verifySignatures'

export const SIGN_CERTIFICATE_ENDPOINT = '/api/v1/sign/certificate'

export const MAX_CERT_BYTES = 5 * 1024 * 1024
export const MAX_METADATA_CHARS = 250

export type SignMode = 'visual' | 'certificate' | 'verify'

export interface VisibleCertPlacement {
  page: number
  cx: number
  cy: number
  width: number
  height: number
}

export interface CertificateSignOptions {
  certificate: File
  passphrase: string
  visible: boolean
  placement: VisibleCertPlacement
  reason: string
  location: string
  contactInfo: string
  tsaUrl: string
  appearanceImage?: Blob | null
}

export function isValidCertificateFilename(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.p12') || lower.endsWith('.pfx')
}

export function dataUrlToPngBlob(dataUrl: string): Blob {
  const [head, b64] = dataUrl.split(',')
  const mime = /data:(.*?);/.exec(head)?.[1] ?? 'image/png'
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

export function buildCertificateSignFormData(
  file: File,
  options: CertificateSignOptions,
): FormData {
  const formData = new FormData()
  formData.append('file', file)
  formData.append('certificate', options.certificate)
  formData.append('passphrase', options.passphrase)
  formData.append('visible', options.visible ? 'true' : 'false')
  formData.append('page', String(options.placement.page))
  formData.append('cx', options.placement.cx.toFixed(3))
  formData.append('cy', options.placement.cy.toFixed(3))
  formData.append('width', options.placement.width.toFixed(2))
  formData.append('height', options.placement.height.toFixed(2))
  formData.append('reason', options.reason.trim())
  formData.append('location', options.location.trim())
  formData.append('contact_info', options.contactInfo.trim())
  formData.append('tsa_url', options.tsaUrl.trim())
  if (options.visible && options.appearanceImage) {
    formData.append('appearance_image', options.appearanceImage, 'signature_appearance.png')
  }
  return formData
}
