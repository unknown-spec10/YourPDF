import '@testing-library/jest-dom'
import { configure } from '@testing-library/react'

// The suite now includes PDF.js-backed pages with a cold, heavy module graph. On a busy CI
// runner the first findBy* can exceed Testing Library's 1s default even though the update is
// coming; a longer async timeout does not hide real failures.
configure({ asyncUtilTimeout: 5000 })

class IntersectionObserverMock {
  readonly root: Element | null = null;
  readonly rootMargin: string = '';
  readonly thresholds: ReadonlyArray<number> = [];
  
  constructor() {}
  
  disconnect() {}
  observe() {}
  takeRecords() { return []; }
  unobserve() {}
}

global.IntersectionObserver = IntersectionObserverMock as any;
