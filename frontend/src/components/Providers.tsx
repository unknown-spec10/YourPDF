'use client'

import { MotionConfig } from 'framer-motion'

export default function Providers({ children }: { children: React.ReactNode }) {
  return (
    /* One place to honour `prefers-reduced-motion` for every framer-motion animation in the
       app. Without it each component animates regardless of the OS setting, and the entrance
       animations here move and fade nearly every panel. */
    <MotionConfig reducedMotion="user">{children}</MotionConfig>
  )
}
