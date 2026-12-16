import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useToolSearchNavigation } from '../useToolSearchNavigation'
import { TOOLS, type Tool } from '@/lib/tools'

const SAMPLE_TOOLS: Tool[] = TOOLS.slice(0, 3)

function makeKeyEvent(key: string) {
  return {
    key,
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<HTMLInputElement>
}

describe('useToolSearchNavigation', () => {
  it('moves activeIndex with ArrowDown and ArrowUp with wrap-around and selects on Enter', () => {
    const onSelect = vi.fn()
    const { result } = renderHook(() =>
      useToolSearchNavigation({
        results: SAMPLE_TOOLS,
        isOpen: true,
        onSelect,
      }),
    )

    expect(result.current.activeIndex).toBe(0)

    const down1 = makeKeyEvent('ArrowDown')
    act(() => result.current.handleKeyDown(down1))
    expect(down1.preventDefault).toHaveBeenCalled()
    expect(result.current.activeIndex).toBe(1)

    act(() => result.current.handleKeyDown(makeKeyEvent('ArrowDown')))
    expect(result.current.activeIndex).toBe(2)

    // Wraps to 0
    act(() => result.current.handleKeyDown(makeKeyEvent('ArrowDown')))
    expect(result.current.activeIndex).toBe(0)

    // Wraps to last
    const up = makeKeyEvent('ArrowUp')
    act(() => result.current.handleKeyDown(up))
    expect(up.preventDefault).toHaveBeenCalled()
    expect(result.current.activeIndex).toBe(2)

    // Enter selects highlighted tool
    const enter = makeKeyEvent('Enter')
    act(() => result.current.handleKeyDown(enter))
    expect(enter.preventDefault).toHaveBeenCalled()
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_TOOLS[2])
  })

  it('clamps activeIndex when results shrink and supports hover + reset', () => {
    const onSelect = vi.fn()
    const { result, rerender } = renderHook(
      ({ results }) =>
        useToolSearchNavigation({
          results,
          isOpen: true,
          onSelect,
        }),
      { initialProps: { results: SAMPLE_TOOLS } },
    )

    act(() => result.current.setActiveIndex(2))
    expect(result.current.activeIndex).toBe(2)

    rerender({ results: SAMPLE_TOOLS.slice(0, 1) })
    expect(result.current.activeIndex).toBe(0)

    act(() => result.current.setActiveIndex(0))
    act(() => result.current.resetActiveIndex())
    expect(result.current.activeIndex).toBe(0)
  })

  it('prevents native search clear on Escape by default and supports custom onEscape', () => {
    const onSelect = vi.fn()
    const { result: defaultHook } = renderHook(() =>
      useToolSearchNavigation({
        results: SAMPLE_TOOLS,
        isOpen: true,
        onSelect,
      }),
    )

    const escDefault = makeKeyEvent('Escape')
    act(() => defaultHook.current.handleKeyDown(escDefault))
    expect(escDefault.preventDefault).toHaveBeenCalled()

    const onEscape = vi.fn()
    const { result: customHook } = renderHook(() =>
      useToolSearchNavigation({
        results: SAMPLE_TOOLS,
        isOpen: true,
        onSelect,
        onEscape,
      }),
    )

    const escCustom = makeKeyEvent('Escape')
    act(() => customHook.current.handleKeyDown(escCustom))
    expect(onEscape).toHaveBeenCalledWith(escCustom)
  })

  it('ignores navigation keys when closed or when results are empty', () => {
    const onSelect = vi.fn()
    const { result } = renderHook(() =>
      useToolSearchNavigation({
        results: SAMPLE_TOOLS,
        isOpen: false,
        onSelect,
      }),
    )

    const down = makeKeyEvent('ArrowDown')
    act(() => result.current.handleKeyDown(down))
    expect(down.preventDefault).not.toHaveBeenCalled()
    expect(result.current.activeIndex).toBe(0)

    const enter = makeKeyEvent('Enter')
    act(() => result.current.handleKeyDown(enter))
    expect(onSelect).not.toHaveBeenCalled()
  })
})
