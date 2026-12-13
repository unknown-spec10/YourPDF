import type { Metadata } from 'next'
import { TOOL_COUNT, TOOLS } from '@/lib/tools'

export interface RouteMetaEntry {
  title: string
  description: string
}

const NON_TOOL_ROUTE_METADATA: Record<string, RouteMetaEntry> = {
  '/tools': {
    title: 'All Tools',
    description: `Browse all ${TOOL_COUNT} free, private PDF, image, and Office tools on YourPDF.`,
  },
  '/workflows': {
    title: 'Custom Workflows',
    description: 'Chain several PDF steps once, then run the whole recipe on a fresh file.',
  },
  '/how-it-works': {
    title: 'How It Works',
    description:
      'Learn how YourPDF checks, processes, downloads, and immediately deletes your files with zero storage.',
  },
}

const ROUTE_METADATA_MAP: Record<string, RouteMetaEntry> = {
  ...NON_TOOL_ROUTE_METADATA,
  ...Object.fromEntries(
    TOOLS.map((tool) => [
      tool.href,
      {
        title: tool.name,
        description: tool.description,
      },
    ]),
  ),
}

export function getRouteMetadata(href: string): Metadata {
  const entry = ROUTE_METADATA_MAP[href]
  if (!entry) {
    throw new Error(`No metadata configured for route "${href}"`)
  }
  return {
    title: entry.title,
    description: entry.description,
  }
}

export function getAllRouteHrefs(): string[] {
  return Object.keys(ROUTE_METADATA_MAP).sort()
}
