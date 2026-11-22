import { render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import MarkdownPreview from './MarkdownPreview'

test('renders markdown headings and inline styles', () => {
  render(<MarkdownPreview markdown={'# Title\n\nA **bold** and *italic* line.'} />)

  expect(screen.getByRole('heading', { level: 1, name: 'Title' })).toBeInTheDocument()
  expect(screen.getByText('bold').tagName).toBe('STRONG')
  expect(screen.getByText('italic').tagName).toBe('EM')
})

test('strips raw HTML and remote images but keeps data images', () => {
  render(
    <MarkdownPreview
      markdown={
        '<script>alert(1)</script>\n\n' +
        '![remote](https://tracker.example/pixel.png)\n\n' +
        '![pixel](data:image/png;base64,AAAA)'
      }
    />,
  )

  const preview = screen.getByTestId('markdown-preview')
  expect(preview.querySelector('script')).toBeNull()
  expect(preview.querySelector('img[src^="https://"]')).toBeNull()
  expect(preview.querySelector('img[src^="data:image/"]')).not.toBeNull()
  expect(preview.innerHTML).not.toContain('onerror')
})
