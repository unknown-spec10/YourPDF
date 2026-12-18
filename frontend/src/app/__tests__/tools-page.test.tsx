import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES } from '@/lib/limits'
import { IMAGE_TOOLS, OFFICE_RELATED_PDF_EXPORT_HREFS, OFFICE_TOOLS, PDF_TOOLS } from '@/lib/tools'
import ToolsPage from '../tools/page'

const handoffMocks = vi.hoisted(() => ({
  stashFile: vi.fn(),
  stashFiles: vi.fn(),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: handoffMocks.stashFile,
  stashFiles: handoffMocks.stashFiles,
  takeFile: vi.fn().mockResolvedValue(null),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: vi.fn().mockResolvedValue(undefined),
}))

const navigationState = vi.hoisted(() => ({
  search: '',
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: (href: string, options?: { scroll?: boolean }) => {
      navigationState.push(href, options)
      const [, qs = ''] = href.split('?')
      navigationState.search = qs
    },
  }),
  useSearchParams: () => new URLSearchParams(navigationState.search),
}))

describe('ToolsPage category query parameter', () => {
  beforeEach(() => {
    navigationState.search = ''
    navigationState.push.mockReset()
  })

  afterEach(() => {
    navigationState.search = ''
  })

  it('activates the Image tab when ?category=image is present', () => {
    navigationState.search = 'category=image'
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'false')
  })

  it('activates the Office tab when ?category=office is present', () => {
    navigationState.search = 'category=office'
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: /^Office\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'false')
  })

  it('activates the PDF tab when ?category=pdf is present', () => {
    navigationState.search = 'category=pdf'
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: /^PDF\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'false')
  })

  it('defaults to the All tab when category is missing, all, or invalid', () => {
    for (const search of ['', 'category=all', 'category=unknown']) {
      navigationState.search = search
      const { unmount } = render(<ToolsPage />)
      expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'true')
      unmount()
    }
  })

  it('syncs tab selection to the URL via router.push and reacts to query string changes', () => {
    const { rerender } = render(<ToolsPage />)

    const imageTab = screen.getByRole('tab', { name: /^Image\b/i })
    fireEvent.click(imageTab)
    expect(navigationState.push).toHaveBeenCalledWith('/tools?category=image', { scroll: false })

    rerender(<ToolsPage />)
    expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'true')

    // Simulate footer link or browser Back restoring another category
    navigationState.search = 'category=office'
    rerender(<ToolsPage />)
    expect(screen.getByRole('tab', { name: /^Office\b/i })).toHaveAttribute('aria-selected', 'true')

    // Clicking All returns to clean /tools URL
    fireEvent.click(screen.getByRole('tab', { name: /^All\b/i }))
    expect(navigationState.push).toHaveBeenCalledWith('/tools', { scroll: false })
  })

  it('initializes and syncs the search input from the q query parameter', () => {
    navigationState.search = 'q=workflow'
    const { rerender } = render(<ToolsPage />)

    const searchInput = screen.getByRole('searchbox', { name: 'Search tools' })
    expect(searchInput).toHaveValue('workflow')
    expect(screen.getByRole('link', { name: /Custom Workflows/i })).toHaveAttribute('href', '/workflows')

    // React to URL query change (e.g. navigating from hero search or browser Back)
    navigationState.search = 'q=url'
    rerender(<ToolsPage />)
    expect(searchInput).toHaveValue('url')
    expect(screen.getByRole('link', { name: /HTML to PDF/i })).toHaveAttribute('href', '/html-to-pdf')

    // Clearing search removes the q query parameter from the URL
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(navigationState.push).toHaveBeenCalledWith('/tools', { scroll: false })
    rerender(<ToolsPage />)
    expect(searchInput).toHaveValue('')
  })

  it('renders all 7 Image tools in a flat grid with h2 card headings and no tone subheaders', () => {
    navigationState.search = 'category=image'
    render(<ToolsPage />)

    for (const heading of ['Organize', 'Optimize', 'Convert', 'Security']) {
      expect(screen.queryByRole('heading', { level: 2, name: heading })).not.toBeInTheDocument()
    }
    expect(screen.queryByRole('heading', { level: 2, name: 'Related PDF exports' })).not.toBeInTheDocument()

    const h2Headings = screen.getAllByRole('heading', { level: 2 })
    expect(h2Headings).toHaveLength(IMAGE_TOOLS.length)
    for (const tool of IMAGE_TOOLS) {
      expect(screen.getByRole('heading', { level: 2, name: tool.name })).toBeInTheDocument()
    }
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
  })

  it('renders all 7 Office tools in a flat grid followed by Related PDF exports with h3 cards', () => {
    navigationState.search = 'category=office'
    render(<ToolsPage />)

    for (const heading of ['Organize', 'Optimize', 'Convert', 'Security']) {
      expect(screen.queryByRole('heading', { level: 2, name: heading })).not.toBeInTheDocument()
    }

    for (const tool of OFFICE_TOOLS) {
      expect(screen.getByRole('heading', { level: 2, name: tool.name })).toBeInTheDocument()
    }

    const relatedHeading = screen.getByRole('heading', { level: 2, name: 'Related PDF exports' })
    const relatedSection = relatedHeading.closest('section')
    expect(relatedSection).not.toBeNull()

    const relatedCardHeadings = within(relatedSection!).getAllByRole('heading', { level: 3 })
    expect(relatedCardHeadings).toHaveLength(OFFICE_RELATED_PDF_EXPORT_HREFS.length)

    const relatedLinks = within(relatedSection!).getAllByRole('link')
    expect(relatedLinks.map((link) => link.getAttribute('href'))).toEqual([
      ...OFFICE_RELATED_PDF_EXPORT_HREFS,
    ])
  })

  it('keeps PDF and All tabs grouped into Organize, Optimize, Convert, and Security with h3 cards', () => {
    for (const search of ['', 'category=pdf']) {
      navigationState.search = search
      const { unmount } = render(<ToolsPage />)

      const sectionHeadings = screen.getAllByRole('heading', { level: 2 }).map((el) => el.textContent)
      expect(sectionHeadings).toEqual(['Organize', 'Optimize', 'Convert', 'Security'])

      const cardHeadings = screen.getAllByRole('heading', { level: 3 })
      expect(cardHeadings.length).toBeGreaterThanOrEqual(PDF_TOOLS.length)
      unmount()
    }
  })

  it('keeps search results flat with h2 card headings and hides Related PDF exports', () => {
    navigationState.search = 'category=office&q=word'
    render(<ToolsPage />)

    for (const heading of ['Organize', 'Optimize', 'Convert', 'Security', 'Related PDF exports']) {
      expect(screen.queryByRole('heading', { level: 2, name: heading })).not.toBeInTheDocument()
    }
    expect(screen.getByRole('heading', { level: 2, name: 'Word to PDF' })).toBeInTheDocument()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
  })
})

describe('ToolsPage category tabs reflow layout', () => {
  beforeEach(() => {
    navigationState.search = ''
    navigationState.push.mockReset()
  })

  it('renders the Tool categories tablist with flex-wrap and responsive tab padding', () => {
    render(<ToolsPage />)

    const tablist = screen.getByRole('tablist', { name: 'Tool categories' })
    expect(tablist).toHaveClass('flex-wrap', 'rounded-2xl', 'sm:rounded-full')

    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(4)
    for (const tab of tabs) {
      expect(tab).toHaveClass('flex-auto', 'min-w-0', 'px-2.5', 'sm:px-3.5')
      const icon = tab.querySelector('svg')
      if (icon) {
        expect(icon).toHaveClass('shrink-0')
      }
    }
  })

  it('preserves aria-selected state when switching category tabs', () => {
    const { rerender } = render(<ToolsPage />)

    const allTab = screen.getByRole('tab', { name: /^All\b/i })
    const officeTab = screen.getByRole('tab', { name: /^Office\b/i })

    expect(allTab).toHaveAttribute('aria-selected', 'true')
    expect(officeTab).toHaveAttribute('aria-selected', 'false')

    fireEvent.click(officeTab)
    rerender(<ToolsPage />)

    expect(officeTab).toHaveAttribute('aria-selected', 'true')
    expect(allTab).toHaveAttribute('aria-selected', 'false')
  })
})

function makePdf(name: string, sizeBytes = 1024): File {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  if (sizeBytes !== file.size) {
    Object.defineProperty(file, 'size', { value: sizeBytes })
  }
  return file
}

function makeDragItems(count: number) {
  return Array.from({ length: count }, () => ({ kind: 'file' }))
}

describe('ToolsPage multi-file catalog handoff and drag feedback', () => {
  beforeEach(() => {
    navigationState.search = ''
    navigationState.push.mockReset()
    handoffMocks.stashFile.mockReset()
    handoffMocks.stashFile.mockResolvedValue(undefined)
    handoffMocks.stashFiles.mockReset()
    handoffMocks.stashFiles.mockResolvedValue(undefined)
  })

  it('shows the multi-file catalog tip copy in the header', () => {
    render(<ToolsPage />)
    expect(
      screen.getByText('Tip: Drop one or more files onto any tool card to jump straight in'),
    ).toBeInTheDocument()
  })

  it('shows live drag-over badges for multi-file drops and muted limit tags on constrained cards', () => {
    render(<ToolsPage />)

    const mergeCard = screen.getByRole('link', { name: /Merge PDF/i })
    const splitCard = screen.getByRole('link', { name: /Split PDF/i })
    const compareCard = screen.getByRole('link', { name: /Compare PDF/i })
    const markdownCard = screen.getByRole('link', { name: /Markdown to PDF/i })

    fireEvent.dragOver(mergeCard, {
      dataTransfer: { types: ['Files'], items: makeDragItems(3) },
    })

    expect(within(mergeCard).getByText('Drop 3 files to open')).toBeInTheDocument()
    expect(within(splitCard).getByText('1 file max')).toBeInTheDocument()
    expect(within(compareCard).getByText('Up to 2 files')).toBeInTheDocument()
    expect(within(markdownCard).getByText('Paste text only')).toBeInTheDocument()

    // Hovering Compare PDF with 2 files shows the dedicated compare badge
    fireEvent.dragOver(compareCard, {
      dataTransfer: { types: ['Files'], items: makeDragItems(2) },
    })
    expect(within(compareCard).getByText('Drop 2 files to compare')).toBeInTheDocument()
  })

  it('stashes all 3 dropped files via stashFiles and navigates for multi-file and batch tools', async () => {
    render(<ToolsPage />)
    const files = [makePdf('a.pdf'), makePdf('b.pdf'), makePdf('c.pdf')]

    const mergeCard = screen.getByRole('link', { name: /Merge PDF/i })
    fireEvent.drop(mergeCard, { dataTransfer: { files } })

    await waitFor(() => {
      expect(handoffMocks.stashFiles).toHaveBeenCalledWith('/merge', files)
      expect(navigationState.push).toHaveBeenCalledWith('/merge', undefined)
    })

    handoffMocks.stashFiles.mockClear()
    navigationState.push.mockClear()

    const compressCard = screen.getByRole('link', { name: /Compress PDF/i })
    fireEvent.drop(compressCard, { dataTransfer: { files } })

    await waitFor(() => {
      expect(handoffMocks.stashFiles).toHaveBeenCalledWith('/compress', files)
      expect(navigationState.push).toHaveBeenCalledWith('/compress', undefined)
    })
  })

  it('stashes 2 dropped PDFs for Compare PDF via stashFiles and navigates to /compare', async () => {
    render(<ToolsPage />)
    const files = [makePdf('original.pdf'), makePdf('modified.pdf')]

    const compareCard = screen.getByRole('link', { name: /Compare PDF/i })
    fireEvent.drop(compareCard, { dataTransfer: { files } })

    await waitFor(() => {
      expect(handoffMocks.stashFiles).toHaveBeenCalledWith('/compare', files)
      expect(navigationState.push).toHaveBeenCalledWith('/compare', undefined)
    })
  })

  it('guards multi-file drops onto single-file tools with an inline banner and Open first file action', async () => {
    render(<ToolsPage />)
    const files = [makePdf('first.pdf'), makePdf('second.pdf'), makePdf('third.pdf')]

    const splitCard = screen.getByRole('link', { name: /Split PDF/i })
    fireEvent.drop(splitCard, { dataTransfer: { files } })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Split PDF accepts 1 file at a time/i)
    expect(handoffMocks.stashFile).not.toHaveBeenCalled()
    expect(handoffMocks.stashFiles).not.toHaveBeenCalled()
    expect(navigationState.push).not.toHaveBeenCalled()

    const openFirstButton = within(alert).getByRole('button', { name: 'Open first file' })
    fireEvent.click(openFirstButton)

    await waitFor(() => {
      expect(handoffMocks.stashFile).toHaveBeenCalledWith('/split', files[0])
      expect(navigationState.push).toHaveBeenCalledWith('/split', undefined)
    })
  })

  it('guards 3+ file drops onto Compare PDF with an Open first 2 files action', async () => {
    render(<ToolsPage />)
    const files = [makePdf('v1.pdf'), makePdf('v2.pdf'), makePdf('v3.pdf')]

    const compareCard = screen.getByRole('link', { name: /Compare PDF/i })
    fireEvent.drop(compareCard, { dataTransfer: { files } })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Compare PDF compares up to 2 files/i)
    expect(navigationState.push).not.toHaveBeenCalled()

    fireEvent.click(within(alert).getByRole('button', { name: 'Open first 2 files' }))

    await waitFor(() => {
      expect(handoffMocks.stashFiles).toHaveBeenCalledWith('/compare', [files[0], files[1]])
      expect(navigationState.push).toHaveBeenCalledWith('/compare', undefined)
    })
  })

  it('shows a dismissible inline notice when files are dropped onto text-only tools', async () => {
    render(<ToolsPage />)
    const files = [makePdf('notes.pdf')]

    for (const toolName of ['Markdown to PDF', 'HTML to PDF']) {
      const card = screen.getByRole('link', { name: new RegExp(toolName, 'i') })
      fireEvent.drop(card, { dataTransfer: { files } })

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent(
        new RegExp(`${toolName} accepts pasted or typed content instead of file drops`, 'i'),
      )
      expect(within(alert).queryByRole('button', { name: /Open first/i })).not.toBeInTheDocument()
      expect(handoffMocks.stashFile).not.toHaveBeenCalled()
      expect(handoffMocks.stashFiles).not.toHaveBeenCalled()
      expect(navigationState.push).not.toHaveBeenCalled()

      fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss alert' }))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    }
  })

  it('enforces MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES, and handles IndexedDB failures inline', async () => {
    render(<ToolsPage />)
    const mergeCard = screen.getByRole('link', { name: /Merge PDF/i })

    // > MAX_BATCH_FILES (20)
    const tooMany = Array.from({ length: MAX_BATCH_FILES + 1 }, (_, i) => makePdf(`doc-${i}.pdf`))
    fireEvent.drop(mergeCard, { dataTransfer: { files: tooMany } })
    expect(await screen.findByRole('alert')).toHaveTextContent(/exceeds the 20-file limit/i)
    expect(handoffMocks.stashFiles).not.toHaveBeenCalled()
    expect(navigationState.push).not.toHaveBeenCalled()

    // > MAX_FILE_SIZE_BYTES (30 MB)
    const oversized = [makePdf('huge.pdf', MAX_FILE_SIZE_BYTES + 1)]
    fireEvent.drop(mergeCard, { dataTransfer: { files: oversized } })
    expect(await screen.findByRole('alert')).toHaveTextContent(/30 MB per-file limit/i)
    expect(handoffMocks.stashFiles).not.toHaveBeenCalled()
    expect(navigationState.push).not.toHaveBeenCalled()

    // IndexedDB failure
    handoffMocks.stashFiles.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const validFiles = [makePdf('ok1.pdf'), makePdf('ok2.pdf')]
    fireEvent.drop(mergeCard, { dataTransfer: { files: validFiles } })
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not hand off your files/i)
    expect(navigationState.push).not.toHaveBeenCalled()
  })

  it('rejects wrong-type drops at the catalog without stashing or navigating', async () => {
    render(<ToolsPage />)
    const mergeCard = screen.getByRole('link', { name: /Merge PDF/i })

    const pngs = [
      new File(['png'], 'photo-1.png', { type: 'image/png' }),
      new File(['png'], 'photo-2.png', { type: 'image/png' }),
    ]
    fireEvent.drop(mergeCard, { dataTransfer: { files: pngs } })

    expect(await screen.findByRole('alert')).toHaveTextContent(/can't be opened by Merge PDF/i)
    expect(handoffMocks.stashFiles).not.toHaveBeenCalled()
    expect(handoffMocks.stashFile).not.toHaveBeenCalled()
    expect(navigationState.push).not.toHaveBeenCalled()
  })

  it('rejects aggregate over-cap drops for aggregate tools without stashing', async () => {
    render(<ToolsPage />)
    const mergeCard = screen.getByRole('link', { name: /Merge PDF/i })

    const sixteenMb = 16 * 1024 * 1024
    const files = [makePdf('big-1.pdf', sixteenMb), makePdf('big-2.pdf', sixteenMb)]
    fireEvent.drop(mergeCard, { dataTransfer: { files } })

    expect(await screen.findByRole('alert')).toHaveTextContent(/over the 30 MB limit/i)
    expect(handoffMocks.stashFiles).not.toHaveBeenCalled()
    expect(navigationState.push).not.toHaveBeenCalled()
  })
})
