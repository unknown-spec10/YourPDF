'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Loader2, Plus, ShieldAlert, SlidersHorizontal, X } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'
import {
  formatPdfDateForDisplay,
  isUnparseablePdfDate,
  localInputToPdfDate,
  pdfDateToLocalInput,
} from '@/lib/pdfDate'

type MetadataMode = 'edit' | 'scrub'

type StandardFieldKey =
  | 'title'
  | 'author'
  | 'subject'
  | 'keywords'
  | 'creator'
  | 'producer'
  | 'creation_date'
  | 'mod_date'

type StandardFields = Record<StandardFieldKey, string>

interface CustomFieldRow {
  id: string
  key: string
  value: string
}

interface MetadataInspectData {
  num_pages: number
  pdf_version: string
  title: string
  author: string
  subject: string
  keywords: string
  creator: string
  producer: string
  creation_date: string
  mod_date: string
  custom: Record<string, string>
  has_xmp: boolean
  javascript: number
  embedded_files: number
  thumbnails: number
  has_signatures: boolean
}

interface PendingChangeRow {
  field: string
  original: string
  next: string
}

const EMPTY_STANDARD_FIELDS: StandardFields = {
  title: '',
  author: '',
  subject: '',
  keywords: '',
  creator: '',
  producer: '',
  creation_date: '',
  mod_date: '',
}

const STANDARD_FIELD_LABELS: Record<StandardFieldKey, string> = {
  title: 'Title',
  author: 'Author',
  subject: 'Subject',
  keywords: 'Keywords',
  creator: 'Creator',
  producer: 'Producer',
  creation_date: 'Creation date',
  mod_date: 'Modification date',
}

const STANDARD_FIELD_ORDER: readonly StandardFieldKey[] = [
  'title',
  'author',
  'subject',
  'keywords',
  'creator',
  'producer',
  'creation_date',
  'mod_date',
]

const RESERVED_INFO_KEYS_LOWER = new Set([
  'title',
  'author',
  'subject',
  'keywords',
  'creator',
  'producer',
  'creationdate',
  'moddate',
  'trapped',
])

const INVALID_PDF_NAME_RE = /[\x00-\x20\x7f-\xff()<>[\]{}/%#]/
const MAX_CUSTOM_ENTRIES = 50
const MAX_CUSTOM_KEY_LENGTH = 128
const MAX_CUSTOM_VALUE_LENGTH = 1000

const MODE_OPTIONS: ReadonlyArray<{ value: MetadataMode; label: string }> = [
  { value: 'edit', label: 'Edit fields' },
  { value: 'scrub', label: 'Scrub all' },
]

interface MetadataApplyArgs {
  file: File
  mode: MetadataMode
  standard_fields: string
  custom_fields: string
  clear_xmp: boolean
}

const metadataApplySubmitter = ({
  file,
  mode,
  standard_fields,
  custom_fields,
  clear_xmp,
}: MetadataApplyArgs) =>
  submitJob(
    '/api/v1/metadata/apply',
    buildSingleFileFormData(file, {
      mode,
      standard_fields,
      custom_fields,
      clear_xmp,
    }),
  )

function validateCustomRows(rows: CustomFieldRow[]): string | null {
  const nonEmpty = rows.filter((row) => row.key.trim() !== '' || row.value !== '')
  if (nonEmpty.length > MAX_CUSTOM_ENTRIES) {
    return `At most ${MAX_CUSTOM_ENTRIES} custom metadata entries are allowed.`
  }
  const seen = new Set<string>()
  for (const row of nonEmpty) {
    const key = row.key.trim()
    if (!key) {
      return 'Every custom metadata row needs a key name.'
    }
    if (key.length > MAX_CUSTOM_KEY_LENGTH) {
      return `Custom key "${key.slice(0, 24)}..." exceeds ${MAX_CUSTOM_KEY_LENGTH} characters.`
    }
    if (INVALID_PDF_NAME_RE.test(key)) {
      return `Custom key "${key}" can only use standard letters, numbers, and basic symbols without spaces.`
    }
    if (RESERVED_INFO_KEYS_LOWER.has(key.toLowerCase())) {
      return `Custom key "${key}" conflicts with a standard document property.`
    }
    if (seen.has(key)) {
      return `Duplicate custom metadata key "${key}".`
    }
    seen.add(key)
    if (row.value.length > MAX_CUSTOM_VALUE_LENGTH) {
      return `Value for "${key}" must be ${MAX_CUSTOM_VALUE_LENGTH} characters or fewer.`
    }
  }
  return null
}

function customRowsToRecord(rows: CustomFieldRow[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    result[key] = row.value
  }
  return result
}

export default function MetadataPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<MetadataMode>('edit')
  const [inspectData, setInspectData] = useState<MetadataInspectData | null>(null)
  const [isInspecting, setIsInspecting] = useState(false)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [inspectErrorCode, setInspectErrorCode] = useState<string | null>(null)

  const [standardFields, setStandardFields] = useState<StandardFields>({ ...EMPTY_STANDARD_FIELDS })
  const [customRows, setCustomRows] = useState<CustomFieldRow[]>([])
  const [clearXmp, setClearXmp] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const inspectAbortRef = useRef<AbortController | null>(null)
  const nextRowIdRef = useRef(1)

  const job = useFileJob<MetadataApplyArgs>(metadataApplySubmitter)

  const runInspect = useCallback(async (targetFile: File) => {
    inspectAbortRef.current?.abort()
    const controller = new AbortController()
    inspectAbortRef.current = controller

    setIsInspecting(true)
    setInspectError(null)
    setInspectErrorCode(null)
    setInspectData(null)
    setValidationError(null)

    try {
      const res = await submitJob(
        '/api/v1/metadata/inspect',
        buildSingleFileFormData(targetFile),
        controller.signal,
      )
      if (controller.signal.aborted) return

      if (!res.ok) {
        const { message, code } = await parseJobError(res)
        if (controller.signal.aborted) return
        setInspectError(message)
        setInspectErrorCode(code)
        return
      }

      const payload = (await res.json()) as MetadataInspectData
      if (controller.signal.aborted) return

      setInspectData(payload)
      setStandardFields({
        title: payload.title ?? '',
        author: payload.author ?? '',
        subject: payload.subject ?? '',
        keywords: payload.keywords ?? '',
        creator: payload.creator ?? '',
        producer: payload.producer ?? '',
        creation_date: payload.creation_date ?? '',
        mod_date: payload.mod_date ?? '',
      })
      const entries = Object.entries(payload.custom ?? {})
      setCustomRows(
        entries.map(([key, value]) => ({
          id: `custom-${nextRowIdRef.current++}`,
          key,
          value,
        })),
      )
      setClearXmp(false)
    } catch (err) {
      if ((err as { name?: string } | null)?.name === 'AbortError') return
      setInspectError(networkErrorMessage())
      setInspectErrorCode(null)
    } finally {
      if (inspectAbortRef.current === controller) {
        setIsInspecting(false)
      }
    }
  }, [])

  useEffect(() => {
    return () => {
      inspectAbortRef.current?.abort()
    }
  }, [])

  const handleFileAccepted = useCallback(
    (nextFile: File) => {
      job.reset()
      setFile(nextFile)
      setMode('edit')
      setIsPreviewOpen(false)
      void runInspect(nextFile)
    },
    [job, runInspect],
  )

  const handleReset = useCallback(() => {
    inspectAbortRef.current?.abort()
    setFile(null)
    setMode('edit')
    setInspectData(null)
    setIsInspecting(false)
    setInspectError(null)
    setInspectErrorCode(null)
    setStandardFields({ ...EMPTY_STANDARD_FIELDS })
    setCustomRows([])
    setClearXmp(false)
    setValidationError(null)
    setIsPreviewOpen(false)
    job.reset()
  }, [job])

  const handleRetry = useCallback(() => {
    if (inspectError && file) {
      void runInspect(file)
      return
    }
    job.reset()
  }, [file, inspectError, job, runInspect])

  const updateStandardField = (key: StandardFieldKey, value: string) => {
    setStandardFields((prev) => ({ ...prev, [key]: value }))
    setValidationError(null)
  }

  const addCustomField = () => {
    if (customRows.length >= MAX_CUSTOM_ENTRIES) {
      setValidationError(`At most ${MAX_CUSTOM_ENTRIES} custom metadata entries are allowed.`)
      return
    }
    setCustomRows((prev) => [
      ...prev,
      { id: `custom-${nextRowIdRef.current++}`, key: '', value: '' },
    ])
    setValidationError(null)
  }

  const updateCustomRow = (id: string, patch: Partial<Pick<CustomFieldRow, 'key' | 'value'>>) => {
    setCustomRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))
    setValidationError(null)
  }

  const removeCustomRow = (id: string) => {
    setCustomRows((prev) => prev.filter((row) => row.id !== id))
    setValidationError(null)
  }

  const pendingChanges = useMemo<PendingChangeRow[]>(() => {
    if (!inspectData) return []

    const formatFieldValue = (key: StandardFieldKey, value: string): string =>
      key === 'creation_date' || key === 'mod_date' ? formatPdfDateForDisplay(value) : value

    if (mode === 'scrub') {
      const changes: PendingChangeRow[] = []
      for (const key of STANDARD_FIELD_ORDER) {
        const orig = inspectData[key] ?? ''
        if (orig) {
          changes.push({
            field: STANDARD_FIELD_LABELS[key],
            original: formatFieldValue(key, orig),
            next: '(stripped)',
          })
        }
      }
      for (const [key, orig] of Object.entries(inspectData.custom ?? {})) {
        changes.push({ field: key, original: orig || '(empty)', next: '(stripped)' })
      }
      if (inspectData.has_xmp) {
        changes.push({ field: 'Hidden metadata', original: 'Present', next: '(stripped)' })
      }
      if (inspectData.embedded_files > 0) {
        changes.push({
          field: 'Embedded files',
          original: `${inspectData.embedded_files} detected`,
          next: '0 (stripped)',
        })
      }
      if (inspectData.javascript > 0) {
        changes.push({
          field: 'Interactive scripts',
          original: `${inspectData.javascript} detected`,
          next: '0 (stripped)',
        })
      }
      if (inspectData.thumbnails > 0) {
        changes.push({
          field: 'Page thumbnails',
          original: `${inspectData.thumbnails} detected`,
          next: '0 (stripped)',
        })
      }
      return changes
    }

    const changes: PendingChangeRow[] = []
    for (const key of STANDARD_FIELD_ORDER) {
      const orig = inspectData[key] ?? ''
      const next = standardFields[key] ?? ''
      if (orig !== next) {
        changes.push({
          field: STANDARD_FIELD_LABELS[key],
          original: formatFieldValue(key, orig) || '(empty)',
          next: formatFieldValue(key, next) || '(cleared)',
        })
      }
    }

    const origCustom = inspectData.custom ?? {}
    const nextCustom = customRowsToRecord(customRows)
    const allCustomKeys = new Set([...Object.keys(origCustom), ...Object.keys(nextCustom)])
    for (const key of allCustomKeys) {
      const hasOrig = Object.prototype.hasOwnProperty.call(origCustom, key)
      const hasNext = Object.prototype.hasOwnProperty.call(nextCustom, key)
      if (!hasOrig && hasNext) {
        changes.push({ field: key, original: '(none)', next: nextCustom[key] || '(empty)' })
      } else if (hasOrig && !hasNext) {
        changes.push({ field: key, original: origCustom[key] || '(empty)', next: '(removed)' })
      } else if (origCustom[key] !== nextCustom[key]) {
        changes.push({
          field: key,
          original: origCustom[key] || '(empty)',
          next: nextCustom[key] || '(empty)',
        })
      }
    }

    if (clearXmp && inspectData.has_xmp) {
      changes.push({ field: 'Hidden metadata', original: 'Present', next: '(removed)' })
    }

    return changes
  }, [clearXmp, customRows, inspectData, mode, standardFields])

  const customValidationError = useMemo(
    () => (mode === 'edit' ? validateCustomRows(customRows) : null),
    [customRows, mode],
  )

  const handleSubmit = async () => {
    if (!file || isInspecting || !inspectData) return
    if (mode === 'edit') {
      const err = validateCustomRows(customRows)
      if (err) {
        setValidationError(err)
        return
      }
    }
    setValidationError(null)
    const submittedStandard: Partial<StandardFields> = { ...standardFields }
    for (const dateKey of ['creation_date', 'mod_date'] as const) {
      const currentValue = standardFields[dateKey]
      const originalValue = inspectData[dateKey] ?? ''
      if (currentValue === originalValue && isUnparseablePdfDate(currentValue)) {
        delete submittedStandard[dateKey]
      }
    }
    await job.submit({
      file,
      mode,
      standard_fields: mode === 'edit' ? JSON.stringify(submittedStandard) : '{}',
      custom_fields: mode === 'edit' ? JSON.stringify(customRowsToRecord(customRows)) : '{}',
      clear_xmp: mode === 'scrub' ? true : clearXmp,
    })
  }

  const effectiveJob = useMemo(() => {
    if (inspectError && !job.isError) {
      return {
        ...job,
        isError: true,
        submitError: inspectError,
        errorCode: inspectErrorCode,
      }
    }
    return job
  }, [inspectError, inspectErrorCode, job])

  const downloadFileName = outputFileName(mode === 'scrub' ? 'scrubbed' : 'metadata', file?.name)
  const fileMeta = inspectData
    ? `${inspectData.num_pages} ${inspectData.num_pages === 1 ? 'page' : 'pages'}`
    : isInspecting
      ? 'Inspecting metadata...'
      : undefined

  const inputClass =
    'w-full h-8 px-2.5 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-xs'

  return (
    <>
      <ToolShell
        icon={<SlidersHorizontal className="h-5 w-5" />}
        title="Edit Metadata"
        subtitle="Inspect and edit document properties, or scrub metadata, embedded files, thumbnails, and interactive scripts."
        file={file}
        onFileAccepted={handleFileAccepted}
        onReset={handleReset}
        onRetry={handleRetry}
        fileMeta={fileMeta}
        job={effectiveJob}
        onSubmit={handleSubmit}
        submitLabel={mode === 'scrub' ? 'Scrub metadata' : 'Apply metadata changes'}
        submitDisabled={isInspecting || !inspectData || Boolean(customValidationError)}
        validationError={validationError ?? customValidationError}
        hasUnsavedChanges={pendingChanges.length > 0 && !job.isDone}
        submitHint={
          mode === 'edit' ? (
            <span>
              <button
                type="button"
                onClick={() => setMode('scrub')}
                className="underline decoration-border underline-offset-2 hover:text-foreground transition-colors cursor-pointer"
              >
                Switch to Scrub all
              </button>{' '}
              to remove all properties, hidden metadata, scripts, and embedded files.
            </span>
          ) : (
            <span>
              <button
                type="button"
                onClick={() => setMode('edit')}
                className="underline decoration-border underline-offset-2 hover:text-foreground transition-colors cursor-pointer"
              >
                Switch to Edit fields
              </button>{' '}
              to modify individual properties instead.
            </span>
          )
        }
        dropzoneHint="Inspect and edit document properties, custom fields, hidden metadata, embedded files, interactive scripts, and thumbnails."
        busyMessage={mode === 'scrub' ? 'Scrubbing PDF metadata...' : 'Updating PDF metadata...'}
        doneTitle={mode === 'scrub' ? 'Metadata Scrubbed!' : 'Metadata Updated!'}
        doneBody={
          mode === 'scrub'
            ? 'All document properties, hidden metadata, interactive scripts, embedded files, and page thumbnails have been permanently removed.'
            : 'Your updated PDF metadata has been written to the document. Download it below or chain it to another tool.'
        }
        downloadLabel={mode === 'scrub' ? 'Download Clean PDF' : 'Download Updated PDF'}
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle={inspectError ? 'Could Not Inspect PDF' : 'Metadata Update Failed'}
        settings={
          <div className="flex flex-col gap-3">
            <SegmentedControl
              ariaLabel="Metadata mode"
              options={MODE_OPTIONS}
              value={mode}
              onChange={(next) => {
                setMode(next)
                setValidationError(null)
              }}
              groupClassName="grid grid-cols-2 gap-1 rounded-xl border border-border bg-surface-2 p-1"
              optionClassName={(selected) =>
                `py-1.5 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  selected
                    ? 'bg-surface text-foreground shadow-sm border border-border'
                    : 'text-muted hover:text-foreground border border-transparent'
                }`
              }
            />

            {isInspecting ? (
              <div className="rounded-xl border border-border bg-surface-2/50 p-6 flex items-center justify-center gap-2.5 text-xs text-muted">
                <Loader2 className="h-4 w-4 animate-spin text-accent-text" aria-hidden="true" />
                <span>Inspecting PDF metadata and active content...</span>
              </div>
            ) : mode === 'scrub' ? (
              <div className="rounded-xl border border-border bg-surface-2/40 p-4 flex flex-col gap-2.5">
                <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <ShieldAlert className="h-4 w-4 text-warning shrink-0" aria-hidden="true" />
                  <span>Permanent scrub</span>
                </div>
                <p className="text-xs text-muted leading-relaxed">
                  All document properties, hidden metadata, interactive scripts, embedded files, and
                  page thumbnails will be permanently removed from the output PDF.
                </p>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-2">
                  <h2 className="text-[13px] font-semibold text-foreground">Standard properties</h2>

                  <FormField label="Title" labelClassName="text-[11px] font-medium text-muted">
                    {(fieldProps) => (
                      <input
                        {...fieldProps}
                        type="text"
                        value={standardFields.title}
                        onChange={(e) => updateStandardField('title', e.target.value)}
                        placeholder="Document title"
                        className={inputClass}
                      />
                    )}
                  </FormField>

                  <div className="grid grid-cols-2 gap-2">
                    <FormField label="Author" labelClassName="text-[11px] font-medium text-muted">
                      {(fieldProps) => (
                        <input
                          {...fieldProps}
                          type="text"
                          value={standardFields.author}
                          onChange={(e) => updateStandardField('author', e.target.value)}
                          placeholder="Author name"
                          className={inputClass}
                        />
                      )}
                    </FormField>

                    <FormField label="Subject" labelClassName="text-[11px] font-medium text-muted">
                      {(fieldProps) => (
                        <input
                          {...fieldProps}
                          type="text"
                          value={standardFields.subject}
                          onChange={(e) => updateStandardField('subject', e.target.value)}
                          placeholder="Document subject"
                          className={inputClass}
                        />
                      )}
                    </FormField>
                  </div>

                  <FormField label="Keywords" labelClassName="text-[11px] font-medium text-muted">
                    {(fieldProps) => (
                      <input
                        {...fieldProps}
                        type="text"
                        value={standardFields.keywords}
                        onChange={(e) => updateStandardField('keywords', e.target.value)}
                        placeholder="Comma-separated keywords"
                        className={inputClass}
                      />
                    )}
                  </FormField>

                  <div className="grid grid-cols-2 gap-2">
                    <FormField label="Creator" labelClassName="text-[11px] font-medium text-muted">
                      {(fieldProps) => (
                        <input
                          {...fieldProps}
                          type="text"
                          value={standardFields.creator}
                          onChange={(e) => updateStandardField('creator', e.target.value)}
                          placeholder="Creator app"
                          className={inputClass}
                        />
                      )}
                    </FormField>

                    <FormField label="Producer" labelClassName="text-[11px] font-medium text-muted">
                      {(fieldProps) => (
                        <input
                          {...fieldProps}
                          type="text"
                          value={standardFields.producer}
                          onChange={(e) => updateStandardField('producer', e.target.value)}
                          placeholder="PDF producer"
                          className={inputClass}
                        />
                      )}
                    </FormField>
                  </div>

                  <div className="flex flex-col gap-2">
                    <FormField
                      label="Creation date"
                      labelClassName="text-[11px] font-medium text-muted"
                    >
                      {(fieldProps) => (
                        <div className="flex flex-col gap-1">
                          <input
                            {...fieldProps}
                            type="datetime-local"
                            value={pdfDateToLocalInput(standardFields.creation_date)}
                            onChange={(e) =>
                              updateStandardField(
                                'creation_date',
                                localInputToPdfDate(e.target.value),
                              )
                            }
                            className={inputClass}
                          />
                          {isUnparseablePdfDate(standardFields.creation_date) && (
                            <p className="text-[11px] text-muted leading-snug">
                              Legacy date in file:{' '}
                              <span className="font-mono text-foreground">
                                {standardFields.creation_date}
                              </span>
                              . Pick a date to replace it or{' '}
                              <button
                                type="button"
                                onClick={() => updateStandardField('creation_date', '')}
                                className="underline hover:text-foreground cursor-pointer"
                              >
                                clear
                              </button>
                              .
                            </p>
                          )}
                        </div>
                      )}
                    </FormField>

                    <FormField
                      label="Modification date"
                      labelClassName="text-[11px] font-medium text-muted"
                    >
                      {(fieldProps) => (
                        <div className="flex flex-col gap-1">
                          <input
                            {...fieldProps}
                            type="datetime-local"
                            value={pdfDateToLocalInput(standardFields.mod_date)}
                            onChange={(e) =>
                              updateStandardField('mod_date', localInputToPdfDate(e.target.value))
                            }
                            className={inputClass}
                          />
                          {isUnparseablePdfDate(standardFields.mod_date) && (
                            <p className="text-[11px] text-muted leading-snug">
                              Legacy date in file:{' '}
                              <span className="font-mono text-foreground">
                                {standardFields.mod_date}
                              </span>
                              . Pick a date to replace it or{' '}
                              <button
                                type="button"
                                onClick={() => updateStandardField('mod_date', '')}
                                className="underline hover:text-foreground cursor-pointer"
                              >
                                clear
                              </button>
                              .
                            </p>
                          )}
                        </div>
                      )}
                    </FormField>
                  </div>
                </div>

                <div className="border-t border-border pt-2.5 flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[13px] font-semibold text-foreground">Custom fields</h2>
                    <button
                      type="button"
                      onClick={addCustomField}
                      disabled={customRows.length >= MAX_CUSTOM_ENTRIES}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-accent-text hover:underline disabled:opacity-50 cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Add field</span>
                    </button>
                  </div>

                  {customRows.length === 0 ? (
                    <p className="text-xs text-muted">
                      No custom fields yet. Add your own key-value pairs for tracking IDs or
                      internal tags.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {customRows.map((row, index) => (
                        <div key={row.id} className="flex items-center gap-1.5">
                          <input
                            type="text"
                            aria-label={`Custom metadata key ${index + 1}`}
                            value={row.key}
                            maxLength={MAX_CUSTOM_KEY_LENGTH}
                            onChange={(e) => updateCustomRow(row.id, { key: e.target.value })}
                            placeholder="Key"
                            className="w-2/5 h-8 px-2.5 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-xs font-mono"
                          />
                          <input
                            type="text"
                            aria-label={`Custom metadata value ${index + 1}`}
                            value={row.value}
                            maxLength={MAX_CUSTOM_VALUE_LENGTH}
                            onChange={(e) => updateCustomRow(row.id, { value: e.target.value })}
                            placeholder="Value"
                            className="flex-1 min-w-0 h-8 px-2.5 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => removeCustomRow(row.id)}
                            aria-label={`Remove custom field ${row.key || index + 1}`}
                            className="p-1 rounded-lg text-muted hover:text-danger hover:bg-surface-2 transition-colors cursor-pointer"
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {inspectData?.has_xmp && (
                  <label className="border-t border-border pt-2.5 flex items-start gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={clearXmp}
                      onChange={(e) => setClearXmp(e.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
                    />
                    <span className="text-xs text-foreground leading-snug">
                      Remove hidden metadata
                      <span className="block text-[11px] text-muted mt-0.5">
                        Deletes extra document history while keeping your edited properties.
                      </span>
                    </span>
                  </label>
                )}
              </>
            )}
          </div>
        }
        preview={{
          title: 'Document audit',
          aside: inspectData ? (
            <span className="font-mono text-xs text-muted">
              {inspectData.pdf_version} · {inspectData.num_pages}{' '}
              {inspectData.num_pages === 1 ? 'page' : 'pages'}
            </span>
          ) : undefined,
          children: (
            <div className="p-5 flex flex-col gap-5">
              {isInspecting || !inspectData ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-muted">
                  <Loader2 className="h-5 w-5 animate-spin text-accent-text" aria-hidden="true" />
                  <span>Analyzing document properties and hidden metadata...</span>
                </div>
              ) : (
                <>
                  <div className="flex flex-col divide-y divide-border border-y border-border">
                    <div className="py-2.5 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted">Hidden metadata</span>
                      <span className="font-mono text-foreground">
                        {inspectData.has_xmp
                          ? mode === 'scrub' || clearXmp
                            ? 'Present (will be removed)'
                            : 'Present (preserved)'
                          : 'Not present'}
                      </span>
                    </div>

                    <div className="py-2.5 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted">Embedded files</span>
                      <span
                        className={`font-mono ${
                          inspectData.embedded_files > 0 ? 'text-warning' : 'text-foreground'
                        }`}
                      >
                        {inspectData.embedded_files > 0
                          ? `${inspectData.embedded_files} detected${mode === 'scrub' ? ' (will be removed)' : ''}`
                          : 'None detected'}
                      </span>
                    </div>

                    <div className="py-2.5 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted">Interactive scripts</span>
                      <span
                        className={`font-mono ${
                          inspectData.javascript > 0 ? 'text-warning' : 'text-foreground'
                        }`}
                      >
                        {inspectData.javascript > 0
                          ? `${inspectData.javascript} detected${mode === 'scrub' ? ' (will be removed)' : ''}`
                          : 'None detected'}
                      </span>
                    </div>

                    <div className="py-2.5 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted">Page thumbnails</span>
                      <span className="font-mono text-foreground">
                        {inspectData.thumbnails > 0
                          ? `${inspectData.thumbnails} detected${mode === 'scrub' ? ' (will be removed)' : ''}`
                          : 'None detected'}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2.5">
                    <h3 className="text-xs font-semibold text-foreground">Pending changes</h3>
                    {pendingChanges.length === 0 ? (
                      <div className="rounded-lg border border-border bg-surface-2/40 px-3.5 py-4 text-xs text-muted">
                        {mode === 'scrub'
                          ? 'No populated metadata or active content detected. Scrubbing will still rewrite and clean the PDF.'
                          : 'No edits yet. Update any field in the settings panel to preview changes here.'}
                      </div>
                    ) : (
                      <div className="border border-border rounded-lg overflow-hidden max-h-[320px] overflow-y-auto">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-surface-2 border-b border-border">
                              <th className="py-2 px-3 text-[11px] font-medium text-muted w-1/4">
                                Field
                              </th>
                              <th className="py-2 px-3 text-[11px] font-medium text-muted w-[37.5%]">
                                Original
                              </th>
                              <th className="py-2 px-3 text-[11px] font-medium text-muted w-[37.5%]">
                                New
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {pendingChanges.map((change) => (
                              <tr key={change.field}>
                                <td className="py-2 px-3 font-mono text-xs text-foreground break-words">
                                  {change.field}
                                </td>
                                <td className="py-2 px-3 text-xs text-muted break-words">
                                  {change.original}
                                </td>
                                <td className="py-2 px-3 text-xs text-accent-text bg-surface-2/50 break-words">
                                  {change.next}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  <div
                    className={`rounded-r-lg border-l-2 border-warning px-4 py-3 flex items-start gap-3 ${
                      inspectData.has_signatures ? 'bg-warning-subtle' : 'bg-surface-2/60'
                    }`}
                  >
                    <AlertTriangle
                      className="h-4 w-4 text-warning shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <p className="text-xs text-muted leading-relaxed">
                      <span className="font-semibold text-foreground">
                        Digital signature notice:
                      </span>{' '}
                      {inspectData.has_signatures
                        ? 'This PDF carries a digital signature. Modifying metadata or scrubbing active content will invalidate the existing signature.'
                        : 'Editing properties or removing hidden data creates a new file version and clears any existing digital signature.'}
                    </p>
                  </div>
                </>
              )}
            </div>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={downloadFileName}
        />
      )}
    </>
  )
}
