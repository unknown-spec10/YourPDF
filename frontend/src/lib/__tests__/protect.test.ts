import { describe, expect, it } from 'vitest'
import {
  ALL_PROTECT_PERMISSIONS_FLAG,
  DEFAULT_PROTECT_PERMISSIONS,
  PROTECT_PERMISSION_OPTIONS,
  computeProtectPermissionsFlag,
  isValidProtectPermissionsFlag,
  protectPermissionsFlagRestricts,
} from '@/lib/protect'

describe('protect domain module', () => {
  it('defines all 7 ISO 32000-1 Table 22 permission entries with shortLabels', () => {
    expect(PROTECT_PERMISSION_OPTIONS).toHaveLength(7)
    for (const option of PROTECT_PERMISSION_OPTIONS) {
      expect(option.label.length).toBeGreaterThan(0)
      expect(option.shortLabel.length).toBeGreaterThan(0)
      expect(option.bits).toBeGreaterThan(0)
    }
    expect(ALL_PROTECT_PERMISSIONS_FLAG).toBe(4 | 2048 | 16 | 512 | 8 | 32 | 256 | 1024)
  })

  it('computes permission bitmasks accurately', () => {
    expect(computeProtectPermissionsFlag(DEFAULT_PROTECT_PERMISSIONS)).toBe(
      ALL_PROTECT_PERMISSIONS_FLAG,
    )

    expect(
      computeProtectPermissionsFlag({
        ...DEFAULT_PROTECT_PERMISSIONS,
        print: false,
        highResPrint: false,
      }),
    ).toBe(ALL_PROTECT_PERMISSIONS_FLAG & ~(4 | 2048))

    expect(
      computeProtectPermissionsFlag({
        print: false,
        highResPrint: false,
        copy: false,
        modify: false,
        comments: false,
        fillForms: false,
        assemble: false,
      }),
    ).toBe(0)
  })

  it('validates permission flags and detects restrictions', () => {
    expect(isValidProtectPermissionsFlag(0)).toBe(true)
    expect(isValidProtectPermissionsFlag(ALL_PROTECT_PERMISSIONS_FLAG)).toBe(true)
    expect(isValidProtectPermissionsFlag(0xffffffff)).toBe(true)
    expect(isValidProtectPermissionsFlag(-1)).toBe(false)
    expect(isValidProtectPermissionsFlag(1)).toBe(false)
    expect(isValidProtectPermissionsFlag(3.5)).toBe(false)

    expect(protectPermissionsFlagRestricts(ALL_PROTECT_PERMISSIONS_FLAG)).toBe(false)
    expect(protectPermissionsFlagRestricts(0xffffffff)).toBe(false)
    expect(protectPermissionsFlagRestricts(0)).toBe(true)
    expect(protectPermissionsFlagRestricts(ALL_PROTECT_PERMISSIONS_FLAG & ~4)).toBe(true)
  })
})
