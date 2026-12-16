'use client'

import { useState } from 'react'
import { CheckCircle2, ChevronDown, Eye, EyeOff, Key, Lock, ShieldCheck } from 'lucide-react'
import EncryptedPdfBanner from '@/components/pdf/EncryptedPdfBanner'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import DisclosureSection from '@/components/tool/DisclosureSection'
import FormField from '@/components/tool/FormField'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'

type PermissionKey =
  | 'print'
  | 'highResPrint'
  | 'copy'
  | 'modify'
  | 'comments'
  | 'fillForms'
  | 'assemble'

type PermissionState = Record<PermissionKey, boolean>

interface PermissionOption {
  key: PermissionKey
  label: string
  shortLabel: string
  bits: number
}

// Bit values match pypdf.constants.UserAccessPermissions (ISO 32000-1 Table 22).
const PERMISSION_OPTIONS: readonly PermissionOption[] = [
  { key: 'print', label: 'Allow printing', shortLabel: 'printing', bits: 4 },
  { key: 'highResPrint', label: 'High-res printing', shortLabel: 'high-res printing', bits: 2048 },
  { key: 'copy', label: 'Copy text & images', shortLabel: 'copying', bits: 16 | 512 },
  { key: 'modify', label: 'Edit document', shortLabel: 'editing', bits: 8 },
  { key: 'comments', label: 'Add comments', shortLabel: 'comments', bits: 32 },
  { key: 'fillForms', label: 'Fill forms', shortLabel: 'form filling', bits: 256 },
  { key: 'assemble', label: 'Assemble pages', shortLabel: 'page assembly', bits: 1024 },
]

const DEFAULT_PERMISSIONS: PermissionState = {
  print: true,
  highResPrint: true,
  copy: true,
  modify: true,
  comments: true,
  fillForms: true,
  assemble: true,
}

const ALL_PERMISSIONS_FLAG = PERMISSION_OPTIONS.reduce((mask, opt) => mask | opt.bits, 0)

function computePermissionsFlag(permissions: PermissionState): number {
  return PERMISSION_OPTIONS.reduce(
    (mask, opt) => (permissions[opt.key] ? mask | opt.bits : mask),
    0,
  )
}

function formatRestrictedSummary(permissions: PermissionState): string {
  const restricted = PERMISSION_OPTIONS.filter((opt) => !permissions[opt.key]).map(
    (opt) => opt.shortLabel,
  )
  if (restricted.length === 0) return ''
  if (restricted.length === 1) return restricted[0]
  if (restricted.length === 2) return `${restricted[0]} and ${restricted[1]}`
  if (restricted.length <= 3) {
    return `${restricted.slice(0, -1).join(', ')}, and ${restricted[restricted.length - 1]}`
  }
  return `${restricted.slice(0, 2).join(', ')}, and ${restricted.length - 2} more permissions`
}

interface ProtectPayload {
  password: string
  ownerPassword: string
  permissionsFlag: number
  hasRestrictions: boolean
}

type ProtectArgs = ProtectPayload & { file: File }

function buildProtectParams({
  password,
  ownerPassword,
  permissionsFlag,
  hasRestrictions,
}: ProtectPayload): Record<string, string | number | boolean> {
  const params: Record<string, string | number | boolean> = {}
  if (password) {
    params.password = password
  }
  if (ownerPassword) {
    params.owner_password = ownerPassword
  }
  if (hasRestrictions) {
    params.permissions_flag = permissionsFlag
  }
  return params
}

const protectSubmitter = ({ file, ...payload }: ProtectArgs) =>
  submitJob('/api/v1/protect', buildSingleFileFormData(file, buildProtectParams(payload)))

export default function ProtectPage() {
  const [file, setFile] = useState<File | null>(null)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)

  const [showAdvanced, setShowAdvanced] = useState(false)
  const [ownerPassword, setOwnerPassword] = useState('')
  const [confirmOwnerPassword, setConfirmOwnerPassword] = useState('')
  const [showOwnerPassword, setShowOwnerPassword] = useState(false)
  const [showConfirmOwnerPassword, setShowConfirmOwnerPassword] = useState(false)
  const [permissions, setPermissions] = useState<PermissionState>({ ...DEFAULT_PERMISSIONS })

  const [showPreviewPassword, setShowPreviewPassword] = useState(false)
  const fileUrl = useObjectUrl(file)
  const { isEncrypted: isInputEncrypted } = usePdfPageCount(fileUrl, file)

  const job = useFileJob<ProtectArgs>(protectSubmitter)

  const downloadFileName = outputFileName('protected', file?.name)

  const permissionsFlag = computePermissionsFlag(permissions)
  const hasRestrictions = permissionsFlag !== ALL_PERMISSIONS_FLAG
  const restrictedCount = PERMISSION_OPTIONS.filter((opt) => !permissions[opt.key]).length

  const hasOpenPassword = password.length > 0
  const hasOwnerPassword = ownerPassword.length > 0
  const hasAnyProtection = hasOpenPassword || hasOwnerPassword

  const openPasswordMismatch = confirmPassword.length > 0 && password !== confirmPassword
  const openPasswordsMatch = hasOpenPassword && confirmPassword.length > 0 && password === confirmPassword
  const ownerPasswordMismatch =
    confirmOwnerPassword.length > 0 && ownerPassword !== confirmOwnerPassword
  const missingOwnerPasswordForRestrictions = hasRestrictions && !hasOwnerPassword

  // A filled confirm with an empty primary is a mismatch, not "no password":
  // readiness requires equality whenever either side is non-empty.
  const openPasswordReady =
    password === confirmPassword && (hasOpenPassword || confirmPassword.length === 0)
  const ownerPasswordReady =
    (!hasOwnerPassword && !hasRestrictions && confirmOwnerPassword.length === 0) ||
    (hasOwnerPassword && ownerPassword === confirmOwnerPassword)
  // Same open/permissions password authenticates viewers as owner, bypassing restrictions.
  const sameOpenAndOwnerPassword = hasOpenPassword && hasOwnerPassword && password === ownerPassword

  const canSubmit =
    !isInputEncrypted &&
    hasAnyProtection &&
    openPasswordReady &&
    ownerPasswordReady &&
    !sameOpenAndOwnerPassword

  const togglePermission = (key: PermissionKey) => {
    setPermissions((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const handleSubmit = async () => {
    if (!file || !canSubmit) return
    await job.submit({
      file,
      password,
      ownerPassword,
      permissionsFlag,
      hasRestrictions,
    })
  }

  const handleReset = () => {
    setFile(null)
    setPassword('')
    setConfirmPassword('')
    setShowPassword(false)
    setShowConfirmPassword(false)
    setShowAdvanced(false)
    setOwnerPassword('')
    setConfirmOwnerPassword('')
    setShowOwnerPassword(false)
    setShowConfirmOwnerPassword(false)
    setPermissions({ ...DEFAULT_PERMISSIONS })
    setShowPreviewPassword(false)
    job.reset()
  }

  const hasPermissionsProtection = hasOwnerPassword || hasRestrictions

  const fileMeta = isInputEncrypted
    ? 'Already password-protected'
    : hasOpenPassword && hasPermissionsProtection
      ? 'Password & restrictions set'
      : hasOpenPassword
        ? 'Open password set'
        : hasPermissionsProtection
          ? 'Restrictions set'
          : 'No protection set'

  const previewBadgeLabel =
    hasOpenPassword && hasPermissionsProtection
      ? 'Password & restrictions'
      : hasOpenPassword
        ? 'AES-256 Encrypted'
        : hasPermissionsProtection
          ? 'Restrictions only'
          : 'No protection set'

  const restrictedSummary = formatRestrictedSummary(permissions)
  const previewDescription = (() => {
    if (hasOpenPassword && hasRestrictions) {
      return `Open password required. ${restrictedSummary.charAt(0).toUpperCase()}${restrictedSummary.slice(1)} restricted.`
    }
    if (hasOpenPassword && hasOwnerPassword) {
      return 'Open password required. Permissions password protects document settings.'
    }
    if (hasOpenPassword) {
      return 'Open password required to view this document. AES-256 encryption.'
    }
    if (hasRestrictions) {
      return `Opens without a password. ${restrictedSummary.charAt(0).toUpperCase()}${restrictedSummary.slice(1)} restricted.`
    }
    return 'Opens without a password. Permissions password protects document settings.'
  })()

  return (
    <ToolShell
        icon={<Lock className="h-5 w-5" />}
        title="Protect PDF"
        subtitle="Add a strong password to encrypt and secure your PDF document."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/protect',
          buildFormData: (forFile) =>
            buildSingleFileFormData(
              forFile,
              buildProtectParams({
                password,
                ownerPassword,
                permissionsFlag,
                hasRestrictions,
              }),
            ),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'protected',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={fileMeta}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Encrypt PDF"
        submitDisabled={!canSubmit}
        submitHint={
          isInputEncrypted
            ? 'This PDF is already password-protected. Unlock it first before applying new protection.'
            : undefined
        }
        dropzoneHint="Set an open password, or expand Advanced permissions to restrict printing, copying, or editing."
        busyMessage="Encrypting PDF..."
        doneTitle="PDF Encrypted!"
        doneBody={
          hasOpenPassword
            ? 'Your secured PDF file is ready. Browser preview is unavailable for password-locked files — click below to download.'
            : 'Your secured PDF file is ready. Click below to download.'
        }
        downloadLabel="Download Encrypted PDF"
        enablePdfPreview={!hasOpenPassword}
        previewFileName={downloadFileName}
        errorTitle="Encryption Failed"
        settings={
          <>
            <span className="text-[13px] font-semibold">01 — Password</span>
            <FormField
              label={
                <>
                  <Key className="h-4 w-4 text-muted" aria-hidden="true" />
                  <span>Choose open password</span>
                </>
              }
              labelClassName="flex items-center gap-2 text-[13px] font-semibold"
            >
              {(fieldProps) => (
                <div className="relative">
                  <input
                    {...fieldProps}
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter a secure password to encrypt this file"
                    className="w-full h-11 pl-3.5 pr-10 rounded-lg border border-input-border bg-surface text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute inset-y-0 right-0 px-3 flex items-center text-muted hover:text-foreground cursor-pointer transition-colors"
                    aria-label={showPassword ? 'Hide open password' : 'Show open password'}
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              )}
            </FormField>

            <FormField
              label="Confirm open password"
              labelClassName="text-[13px] font-semibold"
              error={openPasswordMismatch ? 'Open passwords do not match.' : undefined}
              hint={
                openPasswordsMatch ? (
                  <span className="inline-flex items-center gap-1.5 text-success font-medium">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Passwords match · AES-256 encryption</span>
                  </span>
                ) : !openPasswordMismatch ? (
                  'AES-256 encryption. Leave open password blank to restrict permissions only.'
                ) : undefined
              }
            >
              {(fieldProps) => (
                <div className="relative">
                  <input
                    {...fieldProps}
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter your open password"
                    className={`w-full h-11 pl-3.5 pr-10 rounded-lg border bg-surface text-foreground placeholder:text-muted focus:outline-none transition-colors text-sm ${
                      openPasswordMismatch
                        ? 'border-danger focus:border-danger'
                        : 'border-input-border focus:border-accent'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                    className="absolute inset-y-0 right-0 px-3 flex items-center text-muted hover:text-foreground cursor-pointer transition-colors"
                    aria-label={
                      showConfirmPassword
                        ? 'Hide confirm open password'
                        : 'Show confirm open password'
                    }
                  >
                    {showConfirmPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              )}
            </FormField>

            <DisclosureSection
              open={showAdvanced}
              onToggle={() => setShowAdvanced(!showAdvanced)}
              label="Advanced permissions"
              icon={
                <ChevronDown
                  className={`h-4 w-4 text-muted transition-transform duration-200 ${
                    showAdvanced ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              }
              className="border-t border-border pt-3 mt-1"
              buttonClassName="w-full flex flex-row-reverse items-center justify-between text-left py-1 text-[13px] font-semibold text-foreground hover:text-accent transition-colors cursor-pointer"
              panelClassName="mt-3 flex flex-col gap-3.5"
              collapsedSummary={
                hasPermissionsProtection ? (
                  <p className="mt-1 text-xs text-muted leading-relaxed">
                    {hasRestrictions
                      ? `${restrictedCount} ${restrictedCount === 1 ? 'permission' : 'permissions'} restricted${hasOwnerPassword ? ' · permissions password set' : ' · permissions password required'}.`
                      : 'Permissions password set · all actions allowed.'}
                  </p>
                ) : (
                  <p className="mt-1 text-xs text-muted leading-relaxed">
                    Optional permissions password and print, copy, or edit restrictions.
                  </p>
                )
              }
            >
              <div className="flex flex-col gap-3">
                <FormField
                  label="Permissions password"
                  labelClassName="text-xs font-semibold text-muted"
                  error={
                    missingOwnerPasswordForRestrictions
                      ? 'Required when restricting permissions.'
                      : sameOpenAndOwnerPassword
                        ? 'Use a different permissions password than the open password — viewers would open with full permissions.'
                        : undefined
                  }
                >
                  {(fieldProps) => (
                    <div className="relative">
                      <input
                        {...fieldProps}
                        type={showOwnerPassword ? 'text' : 'password'}
                        value={ownerPassword}
                        onChange={(e) => setOwnerPassword(e.target.value)}
                        placeholder="Set permissions password"
                        className={`w-full h-10 pl-3 pr-9 rounded-lg border bg-surface text-foreground placeholder:text-muted focus:outline-none transition-colors text-sm ${
                          missingOwnerPasswordForRestrictions || sameOpenAndOwnerPassword
                            ? 'border-danger focus:border-danger'
                            : 'border-input-border focus:border-accent'
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowOwnerPassword(!showOwnerPassword)}
                        className="absolute inset-y-0 right-0 px-2.5 flex items-center text-muted hover:text-foreground cursor-pointer transition-colors"
                        aria-label={
                          showOwnerPassword
                            ? 'Hide permissions password'
                            : 'Show permissions password'
                        }
                      >
                        {showOwnerPassword ? (
                          <EyeOff className="h-4 w-4" aria-hidden="true" />
                        ) : (
                          <Eye className="h-4 w-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  )}
                </FormField>

                <FormField
                  label="Confirm permissions password"
                  labelClassName="text-xs font-semibold text-muted"
                  error={
                    ownerPasswordMismatch ? 'Permissions passwords do not match.' : undefined
                  }
                >
                  {(fieldProps) => (
                    <div className="relative">
                      <input
                        {...fieldProps}
                        type={showConfirmOwnerPassword ? 'text' : 'password'}
                        value={confirmOwnerPassword}
                        onChange={(e) => setConfirmOwnerPassword(e.target.value)}
                        placeholder="Re-enter permissions password"
                        className={`w-full h-10 pl-3 pr-9 rounded-lg border bg-surface text-foreground placeholder:text-muted focus:outline-none transition-colors text-sm ${
                          ownerPasswordMismatch
                            ? 'border-danger focus:border-danger'
                            : 'border-input-border focus:border-accent'
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmOwnerPassword(!showConfirmOwnerPassword)}
                        className="absolute inset-y-0 right-0 px-2.5 flex items-center text-muted hover:text-foreground cursor-pointer transition-colors"
                        aria-label={
                          showConfirmOwnerPassword
                            ? 'Hide confirm permissions password'
                            : 'Show confirm permissions password'
                        }
                      >
                        {showConfirmOwnerPassword ? (
                          <EyeOff className="h-4 w-4" aria-hidden="true" />
                        ) : (
                          <Eye className="h-4 w-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  )}
                </FormField>
              </div>

              <div className="grid grid-cols-2 gap-x-3 gap-y-2 pt-1">
                {PERMISSION_OPTIONS.map((option) => (
                  <label
                    key={option.key}
                    className="flex items-center gap-2 cursor-pointer select-none text-xs text-foreground leading-snug"
                  >
                    <input
                      type="checkbox"
                      checked={permissions[option.key]}
                      onChange={() => togglePermission(option.key)}
                      className="h-4 w-4 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
                    />
                    <span>{option.label}</span>
                  </label>
                ))}
              </div>
            </DisclosureSection>
          </>
        }
        preview={{
          title: '02 — Lock preview',
          aside: (
            <span
              className={`inline-flex items-center gap-1 shrink-0 rounded-full border px-2.5 py-0.5 text-[10px] font-sans font-bold uppercase tracking-widest ${
                hasAnyProtection
                  ? 'border-success/30 bg-success-subtle text-success'
                  : 'border-border text-muted'
              }`}
            >
              {hasAnyProtection && <ShieldCheck className="h-3 w-3" aria-hidden="true" />}
              <span>{previewBadgeLabel}</span>
            </span>
          ),
          children: (
            <ScrollableRegion variant="pdf" aria-label="Protected document preview">
              {isInputEncrypted && file ? (
                <EncryptedPdfBanner
                  file={file}
                  returnRoute="/protect"
                  onReset={handleReset}
                  message="This PDF is already password-protected. Unlock it first before applying new protection."
                />
              ) : (
                /*
                  The pane is capped at 52vh / 68vh, but a 560 px-wide 3:4 frame is 747 px tall,
                  so the card centred in it fell below the fold on short or landscape viewports.
                  Bounding the width by 0.75 x the pane cap keeps the page shape and keeps the
                  whole frame - and so the secured card and its reveal control - inside the pane.
                */
                <PdfFirstPage
                  url={fileUrl}
                  title="Original PDF first page"
                  frameWidthClassName="max-w-[min(560px,39vh)] lg:max-w-[min(560px,51vh)]"
                  previewClassName={hasAnyProtection ? 'blur-sm' : ''}
                  placeholder="No document loaded"
                >
                  {fileUrl && (
                    <div className="absolute inset-0 bg-overlay backdrop-blur-[2px] flex flex-col items-center justify-center p-6 text-center">
                      {hasAnyProtection ? (
                        <div
                          key="locked-state"
                          className="animate-panel-scale-in flex flex-col items-center gap-2.5 w-full"
                        >
                          <div className="h-12 w-12 rounded-full bg-success-subtle text-success flex items-center justify-center">
                            <Lock className="h-6 w-6" />
                          </div>
                          <div className="text-sm font-semibold text-foreground">
                            Document Secured
                          </div>
                          <p className="text-xs text-muted max-w-[30ch]">{previewDescription}</p>
                          {hasOpenPassword ? (
                            <div className="mt-1 w-full max-w-[240px] bg-surface border border-card-border rounded-lg p-2.5 flex items-center justify-between gap-2">
                              <span className="text-xs font-mono text-foreground truncate select-none">
                                {showPreviewPassword ? password : '•'.repeat(password.length)}
                              </span>
                              <button
                                type="button"
                                onClick={() => setShowPreviewPassword(!showPreviewPassword)}
                                className="text-muted hover:text-foreground cursor-pointer transition-colors p-1"
                                aria-label={
                                  showPreviewPassword
                                    ? 'Hide preview password'
                                    : 'Show preview password'
                                }
                                title={
                                  showPreviewPassword
                                    ? 'Hide preview password'
                                    : 'Show preview password'
                                }
                              >
                                {showPreviewPassword ? (
                                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                                ) : (
                                  <Eye className="h-4 w-4" aria-hidden="true" />
                                )}
                              </button>
                            </div>
                          ) : (
                            <div className="mt-1 px-3 py-1.5 bg-surface border border-card-border rounded-lg text-xs font-mono text-muted">
                              No open password · Owner lock
                            </div>
                          )}
                        </div>
                      ) : (
                        <div
                          key="unlocked-state"
                          className="animate-panel-fade flex flex-col items-center gap-2"
                        >
                          <div className="h-11 w-11 rounded-full bg-surface-2 text-muted flex items-center justify-center">
                            <Lock className="h-5 w-5" />
                          </div>
                          <div className="text-xs font-bold text-muted">No Protection Set</div>
                          <p className="text-[11px] text-muted max-w-[28ch]">
                            Enter an open password or set advanced permissions to preview the
                            encrypted state.
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </PdfFirstPage>
              )}
            </ScrollableRegion>
          ),
        }}
      />
  )
}
