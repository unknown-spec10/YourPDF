import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  BATCH_CONCURRENCY,
  LIGHT_BATCH_CONCURRENCY,
  MAX_CONTENT_MB,
  MAX_FILE_SIZE_MB,
  MAX_IMAGE_DIMENSION,
  MAX_RENDER_PAGES,
  MAX_SOURCE_PAGES,
  MAX_SPLIT_RANGES,
  MAX_TOTAL_UPLOAD_MB,
  TARGET_KB_MAX,
  TARGET_KB_MIN,
} from '../limits'
import { workflowBatchConcurrency } from '../workflows'

/**
 * The browser refuses an oversize upload before sending it (the host rejects >32 MiB before
 * the app can answer 413), so the TS mirror is the only client-side wall. It has no link to
 * the backend: this test is that link.
 */
const BACKEND = resolve(process.cwd(), '..', 'backend', 'app')
const FRONTEND_SRC = resolve(process.cwd(), 'src')

type ApiLane = 'heavy' | 'light'

function backendConstant(file: string, name: string): number {
  const source = readFileSync(resolve(BACKEND, file), 'utf8')
  const match = source.match(
    new RegExp(`${name}\\s*(?::\\s*int\\s*)?=\\s*Field\\(\\s*(\\d+)|${name}\\s*=\\s*([\\d_]+)`),
  )
  expect(match, `${name} not found in ${file}`).not.toBeNull()
  return Number((match![1] ?? match![2]).replaceAll('_', ''))
}

function parseBackendRouteLanes(): Map<string, ApiLane> {
  const source = readFileSync(resolve(BACKEND, 'middleware.py'), 'utf8')
  const blockMatch = source.match(/API_ROUTE_LANES\s*:\s*dict\[str,\s*ApiLane\]\s*=\s*\{([\s\S]*?)\n\}/)
  expect(blockMatch, 'API_ROUTE_LANES not found in backend/app/middleware.py').not.toBeNull()

  const lanes = new Map<string, ApiLane>()
  const entryRegex = /"([^"]+)":\s*(LANE_HEAVY|LANE_LIGHT)\s*,/g
  for (const match of blockMatch![1].matchAll(entryRegex)) {
    lanes.set(match[1], match[2] === 'LANE_HEAVY' ? 'heavy' : 'light')
  }
  expect(lanes.size, 'Parsed zero routes from API_ROUTE_LANES').toBeGreaterThan(0)
  return lanes
}

function normalizeApiRoute(endpoint: string): string {
  const stripped = endpoint.startsWith('/api/v1/')
    ? endpoint.slice('/api/v1'.length)
    : endpoint.startsWith('/api/')
      ? endpoint.slice('/api'.length)
      : endpoint
  return stripped.replace(/\/+$/, '') || '/'
}

function resolveConcurrencyExpr(expr: string | undefined, pageName: string): number {
  if (!expr) return BATCH_CONCURRENCY
  if (expr === 'BATCH_CONCURRENCY') return BATCH_CONCURRENCY
  if (expr === 'LIGHT_BATCH_CONCURRENCY') return LIGHT_BATCH_CONCURRENCY
  if (/^\d+$/.test(expr)) return Number(expr)
  if (expr === 'batchConcurrency' && pageName === 'workflows') {
    return workflowBatchConcurrency([])
  }
  throw new Error(`Unrecognized batch concurrency expression "${expr}" in ${pageName}`)
}

function extractBatchConfigs(): Array<{
  page: string
  endpoint: string
  route: string
  concurrencyExpr: string
  concurrency: number
}> {
  const appDir = resolve(FRONTEND_SRC, 'app')
  const wrapperComponents = ['OfficeToPdfPage', 'OfficeToImagesPage', 'PdfToOfficePage'] as const
  const wrapperConcurrencies = new Map<string, string>()

  for (const component of wrapperComponents) {
    const compSource = readFileSync(
      resolve(FRONTEND_SRC, 'components', 'tool', `${component}.tsx`),
      'utf8',
    )
    const concMatch = compSource.match(/concurrency:\s*([A-Za-z0-9_]+)/)
    expect(concMatch, `Missing concurrency in ${component}.tsx`).not.toBeNull()
    wrapperConcurrencies.set(component, concMatch![1])
  }

  const results: Array<{
    page: string
    endpoint: string
    route: string
    concurrencyExpr: string
    concurrency: number
  }> = []

  for (const entry of readdirSync(appDir).sort()) {
    const pagePath = resolve(appDir, entry, 'page.tsx')
    if (!existsSync(pagePath)) continue
    const source = readFileSync(pagePath, 'utf8')

    const matchedWrapper = wrapperComponents.find((comp) => source.includes(`<${comp}`))
    const usesBatch =
      source.includes('supportsBatch') ||
      source.includes('useBatchJob(') ||
      matchedWrapper === 'OfficeToImagesPage' ||
      matchedWrapper === 'PdfToOfficePage'

    if (!usesBatch) continue

    const endpointMatch =
      source.match(/batch=\{\{[\s\S]*?endpoint:\s*['"]([^'"]+)['"]/) ??
      source.match(/useBatchJob\(\{[\s\S]*?endpoint:\s*['"]([^'"]+)['"]/) ??
      source.match(/endpoint=["']([^'"]+)["']/)
    expect(endpointMatch, `Missing batch endpoint in src/app/${entry}/page.tsx`).not.toBeNull()

    const directConcurrency =
      source.match(/batch=\{\{[\s\S]*?concurrency:\s*([A-Za-z0-9_]+)/)?.[1] ??
      source.match(/useBatchJob\(\{[\s\S]*?concurrency:\s*([A-Za-z0-9_]+)/)?.[1]

    const concurrencyExpr =
      directConcurrency ?? (matchedWrapper ? wrapperConcurrencies.get(matchedWrapper) : undefined)

    results.push({
      page: entry,
      endpoint: endpointMatch![1],
      route: normalizeApiRoute(endpointMatch![1]),
      concurrencyExpr: concurrencyExpr ?? 'BATCH_CONCURRENCY (default)',
      concurrency: resolveConcurrencyExpr(concurrencyExpr, entry),
    })
  }

  return results
}

describe('frontend limits mirror the backend', () => {
  it('upload and page caps', () => {
    expect(MAX_TOTAL_UPLOAD_MB).toBe(backendConstant('config.py', 'max_total_upload_mb'))
    expect(MAX_FILE_SIZE_MB).toBe(backendConstant('config.py', 'max_file_size_mb'))
    expect(MAX_RENDER_PAGES).toBe(backendConstant('config.py', 'max_render_pages'))
    expect(MAX_SOURCE_PAGES).toBe(backendConstant('config.py', 'max_source_pages'))
  })

  it('image, editor-text and target-size caps', () => {
    expect(MAX_IMAGE_DIMENSION).toBe(backendConstant('limits.py', 'MAX_IMAGE_DIMENSION'))
    expect(MAX_CONTENT_MB).toBe(backendConstant('limits.py', 'WEB_CONTENT_MAX_MB'))
    expect(TARGET_KB_MIN).toBe(backendConstant('limits.py', 'TARGET_KB_MIN'))
    expect(TARGET_KB_MAX).toBe(backendConstant('limits.py', 'TARGET_KB_MAX'))
    expect(MAX_SPLIT_RANGES).toBe(backendConstant('limits.py', 'MAX_SPLIT_RANGES'))
  })

  it('keeps batch concurrency below backend lane ingress caps and aligns every batch route with API_ROUTE_LANES', () => {
    const maxHeavyIngress =
      backendConstant('config.py', 'max_concurrent_heavy_jobs') +
      backendConstant('config.py', 'max_queued_heavy_jobs')
    const maxLightIngress =
      backendConstant('config.py', 'max_concurrent_light_jobs') +
      backendConstant('config.py', 'max_queued_light_jobs')

    // Leave at least one ingress slot open so a single batch cannot starve concurrent requests.
    expect(BATCH_CONCURRENCY).toBeLessThan(maxHeavyIngress)
    expect(LIGHT_BATCH_CONCURRENCY).toBeLessThan(maxLightIngress)

    const routeLanes = parseBackendRouteLanes()
    const batchConfigs = extractBatchConfigs()
    expect(batchConfigs.length).toBeGreaterThanOrEqual(24)

    for (const cfg of batchConfigs) {
      const lane = routeLanes.get(cfg.route)
      expect(
        lane,
        `Frontend batch route ${cfg.page} (${cfg.route}) is missing from backend API_ROUTE_LANES`,
      ).toBeDefined()

      if (lane === 'heavy') {
        expect(
          cfg.concurrencyExpr,
          `Heavy-lane route ${cfg.page} (${cfg.route}) must not use LIGHT_BATCH_CONCURRENCY`,
        ).not.toBe('LIGHT_BATCH_CONCURRENCY')
        expect(
          cfg.concurrency,
          `Heavy-lane route ${cfg.page} (${cfg.route}) exceeds BATCH_CONCURRENCY (${BATCH_CONCURRENCY})`,
        ).toBeLessThanOrEqual(BATCH_CONCURRENCY)
        expect(
          cfg.concurrency,
          `Heavy-lane route ${cfg.page} (${cfg.route}) must stay below max heavy ingress (${maxHeavyIngress})`,
        ).toBeLessThan(maxHeavyIngress)
      } else {
        expect(
          cfg.concurrency,
          `Light-lane route ${cfg.page} (${cfg.route}) exceeds LIGHT_BATCH_CONCURRENCY (${LIGHT_BATCH_CONCURRENCY})`,
        ).toBeLessThanOrEqual(LIGHT_BATCH_CONCURRENCY)
        expect(
          cfg.concurrency,
          `Light-lane route ${cfg.page} (${cfg.route}) must stay below max light ingress (${maxLightIngress})`,
        ).toBeLessThan(maxLightIngress)
      }
    }
  })
})
