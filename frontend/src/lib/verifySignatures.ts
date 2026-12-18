import { API_URL, apiKeyHeaders } from '@/lib/api'

export const VERIFY_SIGNATURES_ENDPOINT = '/api/v1/signatures/verify'

export interface SignatureVerificationItem {
  field_name: string
  signer_name: string
  signer_email: string | null
  issuer: string
  serial_number: string | null
  signing_time: string | null
  timestamp_time: string | null
  has_timestamp: boolean
  reason: string | null
  location: string | null
  contact_info: string | null
  valid_from: string | null
  valid_to: string | null
  certificate_expired: boolean
  integrity_intact: boolean
  covers_whole_document: boolean
  modified_after_signing: boolean
  status: 'valid' | 'warning' | 'invalid'
  summary: string
}

export interface SignatureVerificationReport {
  signed: boolean
  signature_count: number
  all_valid: boolean
  summary: string
  signatures: SignatureVerificationItem[]
}

export async function verifyPdfSignatures(
  file: File,
  signal?: AbortSignal,
): Promise<SignatureVerificationReport | null> {
  const form = new FormData()
  form.append('file', file)
  const response = await fetch(`${API_URL}${VERIFY_SIGNATURES_ENDPOINT}`, {
    method: 'POST',
    body: form,
    signal,
    headers: apiKeyHeaders(),
  })
  if (!response.ok) {
    let detail = 'Could not verify signatures in this PDF.'
    if (typeof response.json === 'function') {
      try {
        const body = (await response.json()) as { detail?: string }
        if (typeof body?.detail === 'string' && body.detail.trim()) {
          detail = body.detail.trim()
        }
      } catch {
        // non-JSON error body
      }
    }
    throw new Error(detail)
  }
  if (typeof response.json !== 'function') {
    return null
  }
  try {
    const data = (await response.json()) as Partial<SignatureVerificationReport>
    if (typeof data?.signed !== 'boolean' || !Array.isArray(data?.signatures)) {
      return null
    }
    return data as SignatureVerificationReport
  } catch {
    return null
  }
}

export function formatUtcTimestamp(iso: string | null): string {
  if (!iso) return 'Not recorded'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

export function formatUtcDate(iso: string | null): string {
  if (!iso) return 'Unknown'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toISOString().slice(0, 10)
}
