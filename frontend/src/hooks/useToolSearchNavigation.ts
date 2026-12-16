import { useCallback, useState, type KeyboardEvent } from 'react'
import type { Tool } from '@/lib/tools'

export interface UseToolSearchNavigationOptions {
  results: readonly Tool[]
  isOpen: boolean
  onSelect: (tool: Tool) => void
  onEscape?: (event: KeyboardEvent<HTMLInputElement>) => void
}

export interface UseToolSearchNavigationReturn {
  activeIndex: number
  setActiveIndex: (index: number) => void
  resetActiveIndex: () => void
  handleKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
}

/**
 * Shared keyboard and pointer highlight state for tool search inputs.
 * Supports ArrowDown/ArrowUp wrap-around, Enter selection, mouse-hover activeIndex sync,
 * and Escape handling (defaults to preventing native search-input clear so parent
 * document-level Escape handlers can close disclosures and restore trigger focus).
 */
export function useToolSearchNavigation({
  results,
  isOpen,
  onSelect,
  onEscape,
}: UseToolSearchNavigationOptions): UseToolSearchNavigationReturn {
  const [rawActiveIndex, setRawActiveIndex] = useState(0)

  const activeIndex =
    results.length === 0 ? 0 : Math.min(rawActiveIndex, results.length - 1)

  const setActiveIndex = useCallback((index: number) => {
    setRawActiveIndex(index)
  }, [])

  const resetActiveIndex = useCallback(() => {
    setRawActiveIndex(0)
  }, [])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Escape') {
        if (onEscape) {
          onEscape(event)
        } else {
          // Prevent native search-input clear from consuming Escape so
          // Navbar's document Escape handler closes the disclosure and restores focus.
          event.preventDefault()
        }
        return
      }

      if (!isOpen || results.length === 0) return

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setRawActiveIndex((prev) => {
          const current = Math.min(prev, results.length - 1)
          return (current + 1) % results.length
        })
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setRawActiveIndex((prev) => {
          const current = Math.min(prev, results.length - 1)
          return (current - 1 + results.length) % results.length
        })
      } else if (event.key === 'Enter') {
        const target = results[activeIndex] ?? results[0]
        if (target) {
          event.preventDefault()
          onSelect(target)
        }
      }
    },
    [activeIndex, isOpen, onEscape, onSelect, results],
  )

  return {
    activeIndex,
    setActiveIndex,
    resetActiveIndex,
    handleKeyDown,
  }
}
