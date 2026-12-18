/**
 * Shared PDF protection permission definitions and ISO 32000-1 Table 22 bitmask helpers.
 *
 * Bit values match `pypdf.constants.UserAccessPermissions`.
 * Used by both the standalone `/protect` page and Custom Workflows.
 */

export type ProtectPermissionKey =
  | 'print'
  | 'highResPrint'
  | 'copy'
  | 'modify'
  | 'comments'
  | 'fillForms'
  | 'assemble'

export type ProtectPermissionState = Record<ProtectPermissionKey, boolean>

export interface ProtectPermissionOption {
  key: ProtectPermissionKey
  label: string
  shortLabel: string
  bits: number
}

export const PROTECT_PERMISSION_OPTIONS: readonly ProtectPermissionOption[] = [
  { key: 'print', label: 'Allow printing', shortLabel: 'printing', bits: 4 },
  { key: 'highResPrint', label: 'High-res printing', shortLabel: 'high-res printing', bits: 2048 },
  { key: 'copy', label: 'Copy text & images', shortLabel: 'copying', bits: 16 | 512 },
  { key: 'modify', label: 'Edit document', shortLabel: 'editing', bits: 8 },
  { key: 'comments', label: 'Add comments', shortLabel: 'comments', bits: 32 },
  { key: 'fillForms', label: 'Fill forms', shortLabel: 'form filling', bits: 256 },
  { key: 'assemble', label: 'Assemble pages', shortLabel: 'page assembly', bits: 1024 },
]

export const DEFAULT_PROTECT_PERMISSIONS: ProtectPermissionState = {
  print: true,
  highResPrint: true,
  copy: true,
  modify: true,
  comments: true,
  fillForms: true,
  assemble: true,
}

export const ALL_PROTECT_PERMISSIONS_FLAG = PROTECT_PERMISSION_OPTIONS.reduce(
  (mask, option) => mask | option.bits,
  0,
)

export function computeProtectPermissionsFlag(permissions: ProtectPermissionState): number {
  return PROTECT_PERMISSION_OPTIONS.reduce(
    (mask, option) => (permissions[option.key] ? mask | option.bits : mask),
    0,
  )
}

export function isValidProtectPermissionsFlag(flag: number): boolean {
  if (!Number.isInteger(flag) || flag < 0) return false
  return (flag & ~ALL_PROTECT_PERMISSIONS_FLAG) === 0 || flag === 0xffffffff
}

export function protectPermissionsFlagRestricts(flag: number): boolean {
  return (flag & ALL_PROTECT_PERMISSIONS_FLAG) !== ALL_PROTECT_PERMISSIONS_FLAG
}
