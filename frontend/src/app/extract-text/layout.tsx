import type { ReactNode } from 'react'
import { getRouteMetadata } from '@/lib/routeMetadata'

export const metadata = getRouteMetadata('/extract-text')

export default function Layout({ children }: { children: ReactNode }) {
  return children
}
