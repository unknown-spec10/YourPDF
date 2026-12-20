'use client'

import { useMemo } from 'react'

import BatchQueuePanel, { type BatchQueuePanelProps } from '@/components/tool/BatchQueuePanel'
import type { BatchItem } from '@/hooks/useBatchJob'
import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES } from '@/lib/limits'
import { getBatchChainableTools } from '@/lib/tools'

export interface WorkflowBatchPanelProps
  extends Omit<BatchQueuePanelProps, 'chainableTools' | 'onChainAll'> {
  onChainAll?: (items: BatchItem[], href: string) => void
}

/**
 * Lazy-loaded batch queue wrapper for Custom Workflows.
 *
 * Encapsulates `BatchQueuePanel` and `getBatchChainableTools` (`@/lib/tools`) inside
 * the deferred batch chunk so `/workflows` does not ship the full tool catalog or
 * batch queue UI on cold load.
 */
export default function WorkflowBatchPanel({
  batchJob,
  route = '/workflows',
  onChainAll,
  ...rest
}: WorkflowBatchPanelProps) {
  const doneBatchItems = useMemo(
    () => batchJob.items.filter((item) => item.status === 'done' && Boolean(item.resultBlob)),
    [batchJob.items],
  )
  const batchChainTools = useMemo(() => {
    if (
      !onChainAll ||
      doneBatchItems.length === 0 ||
      doneBatchItems.length > MAX_BATCH_FILES ||
      doneBatchItems.some((item) => (item.resultBlob?.size ?? 0) > MAX_FILE_SIZE_BYTES)
    ) {
      return []
    }
    return getBatchChainableTools({
      route,
      files: doneBatchItems.map((item) => ({
        mimeType: item.resultBlob?.type,
        fileName: item.downloadName ?? item.file.name,
      })),
      totalBytes: doneBatchItems.reduce((sum, item) => sum + (item.resultBlob?.size ?? 0), 0),
    }).all
  }, [doneBatchItems, onChainAll, route])

  return (
    <BatchQueuePanel
      {...rest}
      batchJob={batchJob}
      route={route}
      chainableTools={batchChainTools}
      onChainAll={onChainAll ? (href) => onChainAll(doneBatchItems, href) : undefined}
    />
  )
}
