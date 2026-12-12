import type { ReactNode } from 'react'
import { getRouteMetadata } from '@/lib/routeMetadata'

export const metadata = getRouteMetadata('/watermark-image')

export default function Layout({ children }: { children: ReactNode }) {
  return children
}
