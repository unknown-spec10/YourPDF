import type { ReactNode } from 'react'
import { getRouteMetadata } from '@/lib/routeMetadata'

export const metadata = getRouteMetadata('/pdf-to-markdown')

export default function Layout({ children }: { children: ReactNode }) {
  return children
}
