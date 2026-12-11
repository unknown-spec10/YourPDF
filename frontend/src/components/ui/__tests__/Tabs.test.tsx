import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Tab, TabList, TabPanel, Tabs } from '../Tabs'

function DemoTabs({ initial = 'first' }: { initial?: 'first' | 'second' | 'third' }) {
  const [value, setValue] = useState<'first' | 'second' | 'third'>(initial)
  return (
    <Tabs value={value} onValueChange={setValue}>
      <TabList aria-label="Demo tabs">
        <Tab value="first">First</Tab>
        <Tab value="second">Second</Tab>
        <Tab value="third">Third</Tab>
      </TabList>
      <TabPanel value="first">First content</TabPanel>
      <TabPanel value="second">Second content</TabPanel>
      <TabPanel value="third">Third content</TabPanel>
    </Tabs>
  )
}

describe('Tabs', () => {
  it('links tabs and tabpanels via aria-controls, aria-labelledby, and roving tabIndex', () => {
    render(<DemoTabs />)

    const tablist = screen.getByRole('tablist', { name: 'Demo tabs' })
    expect(tablist).toBeInTheDocument()

    const first = screen.getByRole('tab', { name: 'First' })
    const second = screen.getByRole('tab', { name: 'Second' })
    const third = screen.getByRole('tab', { name: 'Third' })

    expect(first).toHaveAttribute('aria-selected', 'true')
    expect(first).toHaveAttribute('tabindex', '0')
    expect(second).toHaveAttribute('aria-selected', 'false')
    expect(second).toHaveAttribute('tabindex', '-1')
    expect(third).toHaveAttribute('aria-selected', 'false')
    expect(third).toHaveAttribute('tabindex', '-1')

    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveTextContent('First content')
    expect(panel).toHaveAttribute('aria-labelledby', first.id)
    expect(first).toHaveAttribute('aria-controls', panel.id)
    // Inactive tabs must not dangle aria-controls at unmounted panels, and the
    // panel itself is not a tab stop by default (content is focusable).
    expect(second).not.toHaveAttribute('aria-controls')
    expect(third).not.toHaveAttribute('aria-controls')
    expect(panel).not.toHaveAttribute('tabindex')
  })

  it('supports ArrowRight, ArrowLeft, Home, and End keyboard navigation with wrapping', () => {
    render(<DemoTabs />)

    const first = screen.getByRole('tab', { name: 'First' })
    const second = screen.getByRole('tab', { name: 'Second' })
    const third = screen.getByRole('tab', { name: 'Third' })

    first.focus()
    expect(document.activeElement).toBe(first)

    fireEvent.keyDown(first, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(second)
    expect(second).toHaveAttribute('aria-selected', 'true')
    expect(second).toHaveAttribute('tabindex', '0')
    expect(first).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Second content')

    fireEvent.keyDown(second, { key: 'End' })
    expect(document.activeElement).toBe(third)
    expect(third).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Third content')

    // Wraps from last to first on ArrowRight
    fireEvent.keyDown(third, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(first)
    expect(first).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('First content')

    // Wraps from first to last on ArrowLeft
    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(third)
    expect(third).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Third content')

    // Jumps back to first on Home
    fireEvent.keyDown(third, { key: 'Home' })
    expect(document.activeElement).toBe(first)
    expect(first).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('First content')
  })

  it('switches active panel on click', () => {
    render(<DemoTabs />)

    const third = screen.getByRole('tab', { name: 'Third' })
    fireEvent.click(third)

    expect(third).toHaveAttribute('aria-selected', 'true')
    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveTextContent('Third content')
    expect(panel).toHaveAttribute('aria-labelledby', third.id)
    expect(third).toHaveAttribute('aria-controls', panel.id)
  })
})
