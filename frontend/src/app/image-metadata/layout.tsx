import type { ReactNode } from 'react'
import { getRouteMetadata } from '@/lib/routeMetadata'

export const metadata = getRouteMetadata('/image-metadata')

export default function Layout({ children }: { children: ReactNode }) {
  return children
}
