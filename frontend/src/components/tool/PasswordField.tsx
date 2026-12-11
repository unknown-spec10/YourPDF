'use client'

import { useState, type ReactNode } from 'react'
import { Eye, EyeOff } from 'lucide-react'

import FormField from '@/components/tool/FormField'

export interface PasswordFieldProps {
  label: ReactNode
  value: string
  onChange: (value: string) => void
  placeholder?: string
  hint?: ReactNode
  error?: ReactNode
  id?: string
  disabled?: boolean
  autoComplete?: string
}

export default function PasswordField({
  label,
  value,
  onChange,
  placeholder,
  hint,
  error,
  id,
  disabled = false,
  autoComplete,
}: PasswordFieldProps) {
  const [showPassword, setShowPassword] = useState(false)

  return (
    <FormField label={label} hint={hint} error={error} id={id}>
      {(fieldId) => (
        <div className="relative">
          <input
            id={fieldId}
            type={showPassword ? 'text' : 'password'}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            disabled={disabled}
            autoComplete={autoComplete}
            className="w-full h-11 pl-3.5 pr-11 rounded-lg border border-border bg-surface text-foreground placeholder-muted focus:outline-none focus:border-accent transition-colors text-sm"
          />
          <button
            type="button"
            onClick={() => setShowPassword((prev) => !prev)}
            disabled={disabled}
            aria-label={showPassword ? 'Hide password' : 'Show password'}
            title={showPassword ? 'Hide password' : 'Show password'}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted hover:text-foreground transition-colors cursor-pointer p-1 disabled:cursor-not-allowed disabled:opacity-50"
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
  )
}
