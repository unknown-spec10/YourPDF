'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'

import {
  MAX_OCR_LANGUAGES,
  OCR_LANGUAGE_LABELS,
  type OcrLanguageOption,
} from '@/lib/ocr'

export interface OcrLanguagePickerProps {
  languages: readonly OcrLanguageOption[]
  selected: readonly string[]
  onChange: (next: string[]) => void
  maxLanguages?: number
  inputId?: string
  ariaLabel?: string
  compact?: boolean
  showServerCount?: boolean
  disabled?: boolean
}

export default function OcrLanguagePicker({
  languages,
  selected,
  onChange,
  maxLanguages = MAX_OCR_LANGUAGES,
  inputId = 'ocr-language-search',
  ariaLabel = 'Add OCR language',
  compact = false,
  showServerCount = false,
  disabled = false,
}: OcrLanguagePickerProps) {
  const [query, setQuery] = useState('')
  const [isOpen, setIsOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<Array<HTMLLIElement | null>>([])

  const labelMap = useMemo(
    () => new Map(languages.map((item) => [item.code, item.label])),
    [languages],
  )

  const selectedSet = useMemo(() => new Set(selected), [selected])
  const atLimit = selected.length >= maxLanguages

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return languages.filter((item) => {
      if (selectedSet.has(item.code)) return false
      if (!q) return true
      return (
        item.label.toLowerCase().includes(q) ||
        item.code.toLowerCase().includes(q)
      )
    })
  }, [languages, selectedSet, query])

  const showListbox = !disabled && isOpen && !atLimit && filtered.length > 0
  const showEmptyState = !disabled && isOpen && !atLimit && filtered.length === 0

  const safeActiveIndex =
    filtered.length > 0 ? Math.min(Math.max(activeIndex, 0), filtered.length - 1) : -1
  const activeOptionId =
    showListbox && safeActiveIndex >= 0
      ? `${inputId}-option-${filtered[safeActiveIndex].code}`
      : undefined

  useEffect(() => {
    if (!isOpen || atLimit || safeActiveIndex < 0) return
    const activeNode = optionRefs.current[safeActiveIndex]
    if (activeNode && typeof activeNode.scrollIntoView === 'function') {
      activeNode.scrollIntoView({ block: 'nearest' })
    }
  }, [isOpen, atLimit, safeActiveIndex])

  const addLanguage = (code: string) => {
    if (disabled || selectedSet.has(code) || selected.length >= maxLanguages) return
    onChange([...selected, code])
    setQuery('')
    setActiveIndex(0)
    if (selected.length + 1 >= maxLanguages) {
      setIsOpen(false)
    }
  }

  const removeLanguage = (code: string) => {
    if (disabled) return
    onChange(selected.filter((item) => item !== code))
  }

  return (
    <div
      ref={containerRef}
      className="relative"
      onBlur={(event) => {
        if (!containerRef.current?.contains(event.relatedTarget as Node | null)) {
          setIsOpen(false)
        }
      }}
    >
      <div
        className={`rounded-lg border border-border bg-surface transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-ring ${
          compact ? 'p-1.5' : 'p-2.5'
        } ${disabled ? 'cursor-not-allowed opacity-50' : ''}`}
      >
        {selected.length > 0 && (
          <div className={`flex flex-wrap items-center gap-1.5 ${compact ? 'mb-1' : 'mb-2'}`}>
            {selected.map((code) => {
              const label = labelMap.get(code) ?? OCR_LANGUAGE_LABELS[code] ?? code
              return (
                <span
                  key={code}
                  className="inline-flex items-center gap-0.5 rounded-md border border-accent-border bg-accent-subtle pl-2 pr-0.5 py-0.5 text-xs font-medium text-accent-text"
                >
                  <span>{label}</span>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`Remove ${label}`}
                    onClick={() => removeLanguage(code)}
                    className="inline-flex min-h-6 min-w-6 items-center justify-center rounded text-accent-text hover:bg-accent/15 hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              )
            })}
          </div>
        )}

        <input
          id={inputId}
          type="text"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={showListbox}
          aria-controls={showListbox ? `${inputId}-listbox` : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          value={query}
          disabled={disabled || atLimit}
          placeholder={
            atLimit
              ? `Maximum ${maxLanguages} languages selected`
              : `Add language (up to ${maxLanguages})...`
          }
          onFocus={() => {
            if (!disabled && !atLimit) {
              setIsOpen(true)
              setActiveIndex(0)
            }
          }}
          onChange={(event) => {
            if (disabled) return
            setQuery(event.target.value)
            setActiveIndex(0)
            if (!atLimit) setIsOpen(true)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (atLimit) return
              if (!isOpen) {
                setIsOpen(true)
                setActiveIndex(0)
              } else if (filtered.length > 0) {
                setActiveIndex((prev) => (prev + 1) % filtered.length)
              }
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (atLimit) return
              if (!isOpen) {
                setIsOpen(true)
                setActiveIndex(Math.max(filtered.length - 1, 0))
              } else if (filtered.length > 0) {
                setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length)
              }
            } else if (event.key === 'Home' && isOpen && filtered.length > 0) {
              event.preventDefault()
              setActiveIndex(0)
            } else if (event.key === 'End' && isOpen && filtered.length > 0) {
              event.preventDefault()
              setActiveIndex(filtered.length - 1)
            } else if (event.key === 'Enter' && filtered.length > 0 && !atLimit) {
              event.preventDefault()
              const targetIndex = safeActiveIndex >= 0 ? safeActiveIndex : 0
              addLanguage(filtered[targetIndex].code)
            } else if (event.key === 'Escape') {
              setIsOpen(false)
            } else if (event.key === 'Backspace' && !query && selected.length > 0) {
              removeLanguage(selected[selected.length - 1])
            }
          }}
          className="w-full border-0 bg-transparent p-0 text-xs text-foreground placeholder:text-muted focus:ring-0 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
        />
      </div>

      {showListbox && (
        <ul
          id={`${inputId}-listbox`}
          role="listbox"
          aria-label="Available OCR languages"
          className="absolute left-0 right-0 z-20 mt-1 max-h-48 overflow-y-auto rounded-lg border border-border bg-surface py-1 shadow-md"
        >
          {filtered.map((item, index) => {
            const isActive = index === safeActiveIndex
            return (
              <li
                key={item.code}
                id={`${inputId}-option-${item.code}`}
                ref={(node) => {
                  optionRefs.current[index] = node
                }}
                role="option"
                aria-selected={isActive}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => addLanguage(item.code)}
                className={`flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-xs text-foreground hover:bg-surface-2 ${
                  isActive ? 'bg-surface-2' : ''
                }`}
              >
                <span>{item.label}</span>
                <span className="font-mono text-[11px] text-muted">{item.code}</span>
              </li>
            )
          })}
        </ul>
      )}

      {showEmptyState && (
        <p
          role="status"
          aria-live="polite"
          className="absolute left-0 right-0 z-20 mt-1 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted shadow-md"
        >
          No matching languages
        </p>
      )}

      {showServerCount && (
        <p className="mt-1.5 text-[11px] text-muted">
          {languages.length} languages installed on server
        </p>
      )}
    </div>
  )
}
