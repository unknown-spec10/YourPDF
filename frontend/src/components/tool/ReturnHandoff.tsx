'use client'

import type { ReactNode } from 'react'
import { ArrowRight, Info } from 'lucide-react'
import { ToolShellResetButton, useToolShellGuard } from '@/components/tool/ToolShell'

import type { UseReturnHandoffLifecycleResult } from '@/hooks/useToolHandoffs'

export interface ReturnOriginBannerProps {
  message: ReactNode
  onChangeFile: () => void
}

export function ReturnOriginBanner({ message, onChangeFile }: ReturnOriginBannerProps) {
  const guard = useToolShellGuard()
  return (
    <div className="w-full rounded-xl border border-card-border bg-surface px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-muted shadow-sm">
      <div className="flex items-center gap-2.5 min-w-0">
        <Info className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <span>{message}</span>
      </div>
      <ToolShellResetButton
        onClick={guard ? undefined : onChangeFile}
        className="shrink-0 self-end sm:self-center font-medium text-accent-text hover:underline cursor-pointer"
      >
        Change file
      </ToolShellResetButton>
    </div>
  )
}

export interface ReturnHandoffErrorProps {
  error: string | null
}

export function ReturnHandoffError({ error }: ReturnHandoffErrorProps) {
  if (!error) return null
  return (
    <span role="alert" className="mt-2 block text-xs font-medium text-danger">
      {error}
    </span>
  )
}

export interface ReturnContinueButtonProps {
  toolName: string
  isReturning: boolean
  onContinue: () => void
}

export function ReturnContinueButton({
  toolName,
  isReturning,
  onContinue,
}: ReturnContinueButtonProps) {
  return (
    <button
      type="button"
      disabled={isReturning}
      onClick={onContinue}
      className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent px-6 text-sm font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
    >
      <span>{isReturning ? `Opening ${toolName}...` : `Continue in ${toolName}`}</span>
      <ArrowRight className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}

export interface BuildReturnHandoffShellPropsOptions {
  handoff: Pick<
    UseReturnHandoffLifecycleResult,
    'returnTool' | 'isReturning' | 'returnError' | 'onReset' | 'handleReturnToTool'
  >
  hasResultBlob: boolean
  /** When false, suppresses return handoff doneBody/doneActions (e.g. OCR plain-text output). Defaults to true. */
  returnActionEnabled?: boolean
  originBannerMessage: (toolName: string) => ReactNode
  returnDoneMessage: (toolName: string) => ReactNode
  standaloneDoneBody: ReactNode
}

export interface ReturnHandoffShellProps {
  contextBanner: ReactNode
  doneBody: ReactNode
  doneActions: ReactNode
}

/**
 * Produces `ToolShell`'s `contextBanner`, `doneBody`, and `doneActions` props from a
 * `useReturnHandoffLifecycle` result using `ReturnOriginBanner`, `ReturnHandoffError`,
 * and `ReturnContinueButton`.
 */
export function buildReturnHandoffShellProps({
  handoff,
  hasResultBlob,
  returnActionEnabled = true,
  originBannerMessage,
  returnDoneMessage,
  standaloneDoneBody,
}: BuildReturnHandoffShellPropsOptions): ReturnHandoffShellProps {
  const { returnTool, isReturning, returnError, onReset, handleReturnToTool } = handoff
  const showReturnAction = Boolean(returnTool && returnActionEnabled)

  return {
    contextBanner: returnTool ? (
      <ReturnOriginBanner
        message={originBannerMessage(returnTool.name)}
        onChangeFile={onReset}
      />
    ) : null,
    doneBody:
      showReturnAction && returnTool ? (
        <>
          {returnDoneMessage(returnTool.name)}
          <ReturnHandoffError error={returnError} />
        </>
      ) : (
        standaloneDoneBody
      ),
    doneActions:
      showReturnAction && returnTool && hasResultBlob ? (
        <ReturnContinueButton
          toolName={returnTool.name}
          isReturning={isReturning}
          onContinue={() => void handleReturnToTool()}
        />
      ) : undefined,
  }
}
