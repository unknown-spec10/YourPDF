'use client'

import {
  createContext,
  useContext,
  useId,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from 'react'

interface TabsContextValue {
  baseId: string
  value: string
  onValueChange: (value: string) => void
  tabId: (value: string) => string
  panelId: (value: string) => string
}

const TabsContext = createContext<TabsContextValue | null>(null)

function useTabsContext(componentName: string): TabsContextValue {
  const ctx = useContext(TabsContext)
  if (!ctx) {
    throw new Error(`${componentName} must be used inside <Tabs>`)
  }
  return ctx
}

export interface TabsProps<T extends string = string> {
  value: T
  onValueChange: (value: T) => void
  children: ReactNode
}

export function Tabs<T extends string = string>({
  value,
  onValueChange,
  children,
}: TabsProps<T>) {
  const baseId = useId()

  const ctx: TabsContextValue = {
    baseId,
    value,
    onValueChange: (next) => onValueChange(next as T),
    tabId: (tabValue) => `${baseId}-tab-${tabValue}`,
    panelId: (tabValue) => `${baseId}-panel-${tabValue}`,
  }

  return <TabsContext.Provider value={ctx}>{children}</TabsContext.Provider>
}

export interface TabListProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
}

export function TabList({ children, onKeyDown, ...props }: TabListProps) {
  const { onValueChange } = useTabsContext('TabList')

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    if (event.defaultPrevented) return

    const tabs = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])'),
    )
    if (tabs.length === 0) return

    const currentIndex = tabs.indexOf(document.activeElement as HTMLButtonElement)
    let nextIndex: number | null = null

    switch (event.key) {
      case 'ArrowRight':
        nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % tabs.length
        break
      case 'ArrowLeft':
        nextIndex = currentIndex === -1 ? tabs.length - 1 : (currentIndex - 1 + tabs.length) % tabs.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = tabs.length - 1
        break
      default:
        return
    }

    const nextTab = tabs[nextIndex]
    if (!nextTab) return

    event.preventDefault()
    nextTab.focus()
    const nextValue = nextTab.dataset.tabValue
    if (nextValue !== undefined) {
      onValueChange(nextValue)
    }
  }

  return (
    <div role="tablist" onKeyDown={handleKeyDown} {...props}>
      {children}
    </div>
  )
}

export interface TabProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'value'> {
  value: string
  children: ReactNode
}

export function Tab({ value, onClick, children, ...props }: TabProps) {
  const { value: activeValue, onValueChange, tabId, panelId } = useTabsContext('Tab')
  const isSelected = activeValue === value

  return (
    <button
      type="button"
      role="tab"
      id={tabId(value)}
      aria-selected={isSelected}
      // Inactive panels are unmounted (unless forceMount), so only the selected
      // tab may reference its panel — otherwise aria-controls dangles.
      aria-controls={isSelected ? panelId(value) : undefined}
      tabIndex={isSelected ? 0 : -1}
      data-tab-value={value}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) {
          onValueChange(value)
        }
      }}
      {...props}
    >
      {children}
    </button>
  )
}

export interface TabPanelProps extends HTMLAttributes<HTMLDivElement> {
  value: string
  forceMount?: boolean
  children: ReactNode
}

export function TabPanel({
  value,
  forceMount = false,
  // No default tabIndex: panel content in this app always contains focusable
  // elements, so a tabbable panel would be an invisible extra tab stop (APG
  // recommends panel tabIndex=0 only when the panel has no focusable content).
  // Callers with static panels can still pass tabIndex={0} explicitly.
  tabIndex,
  children,
  ...props
}: TabPanelProps) {
  const { value: activeValue, tabId, panelId } = useTabsContext('TabPanel')
  const isSelected = activeValue === value

  if (!isSelected && !forceMount) {
    return null
  }

  return (
    <div
      role="tabpanel"
      id={panelId(value)}
      aria-labelledby={tabId(value)}
      tabIndex={tabIndex}
      hidden={!isSelected || undefined}
      {...props}
    >
      {children}
    </div>
  )
}
