from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    cors_origins: str = Field("http://localhost:3000", validation_alias="CORS_ORIGINS")
    api_key: str = Field("", validation_alias="API_KEY")

    # Hosted-service limits. They exist because Cloud Run rejects an HTTP/1.1 request above
    # 32 MiB before the app runs, and because rasterising a long document produces a download
    # far larger than the upload. `0` disables either one.
    max_file_size_mb: int = Field(30, validation_alias="MAX_FILE_SIZE_MB")
    max_total_upload_mb: int = Field(30, validation_alias="MAX_TOTAL_UPLOAD_MB")
    max_render_pages: int = Field(100, validation_alias="MAX_RENDER_PAGES")
    # Text-only tools (PDF→Markdown, compare, redact) may touch more pages than a rasteriser,
    # but still need a hard ceiling. `0` disables it.
    max_source_pages: int = Field(300, validation_alias="MAX_SOURCE_PAGES")
    # Hard timeout for a spawned Python worker. External tools keep their longer
    # SUBPROCESS_TIMEOUT in tasks/common.py.
    heavy_task_timeout_sec: int = Field(60, validation_alias="HEAVY_TASK_TIMEOUT_SEC")
    # Custom workflows chain several tasks; the worker runner kills the whole chain at this
    # deadline and answers 504. 0 falls back to HEAVY_TASK_TIMEOUT_SEC.
    workflow_timeout_sec: int = Field(60, validation_alias="WORKFLOW_TIMEOUT_SEC")
    # In-process two-lane concurrency caps on /api/ requests per container. Cloud Run ingress
    # concurrency is raised to 8 so static assets and /health stream in parallel while heavy
    # subprocess/worker jobs stay serialized at 1 active job and lightweight in-process routes
    # utilize both vCPUs (2 active jobs), each behind its own bounded, timed FIFO queue
    # (503 + Retry-After).
    max_concurrent_heavy_jobs: int = Field(
        1,
        ge=1,
        validation_alias=AliasChoices("MAX_CONCURRENT_HEAVY_JOBS", "MAX_CONCURRENT_API_JOBS"),
    )
    max_queued_heavy_jobs: int = Field(
        2,
        ge=0,
        validation_alias=AliasChoices("MAX_QUEUED_HEAVY_JOBS", "MAX_QUEUED_API_JOBS"),
    )
    api_queue_timeout_sec: float = Field(60.0, gt=0, validation_alias="API_QUEUE_TIMEOUT_SEC")
    max_concurrent_light_jobs: int = Field(2, ge=1, validation_alias="MAX_CONCURRENT_LIGHT_JOBS")
    max_queued_light_jobs: int = Field(4, ge=0, validation_alias="MAX_QUEUED_LIGHT_JOBS")
    api_light_queue_timeout_sec: float = Field(
        15.0, gt=0, validation_alias="API_LIGHT_QUEUE_TIMEOUT_SEC"
    )
    api_retry_after_sec: int = Field(5, ge=1, validation_alias="API_RETRY_AFTER_SEC")
    # Bounded LRU pool of warm per-module Python workers. Keeps heavy native stacks
    # (PyMuPDF, WeasyPrint, OpenCV, NumPy) warm across requests without leaking them into
    # the FastAPI process. `worker_pool_max_procs=0` disables pooling (one-shot per call).
    worker_pool_max_procs: int = Field(2, validation_alias="WORKER_POOL_MAX_PROCS")
    worker_max_jobs: int = Field(50, validation_alias="WORKER_MAX_JOBS")
    worker_max_rss_mb: int = Field(768, validation_alias="WORKER_MAX_RSS_MB")
    # Persistent rotating log. Empty means <tmp>/yourpdf.log; the stream handler always stays
    # on so Cloud Run still collects stdout.
    log_file: str = Field("", validation_alias="LOG_FILE")
    # Reverse proxies trusted to append X-Forwarded-For (used by the /unlock rate limiter).
    # Empty disables X-Forwarded-For trust so direct clients cannot spoof it. Accepts a
    # comma-separated list of IP addresses, CIDR ranges, or "*" (for managed platforms like
    # Cloud Run where every request arrives through the platform load balancer).
    trusted_proxies: str = Field("", validation_alias="TRUSTED_PROXIES")

    @property
    def max_concurrent_api_jobs(self) -> int:
        return self.max_concurrent_heavy_jobs

    @property
    def max_queued_api_jobs(self) -> int:
        return self.max_queued_heavy_jobs

    @property
    def cors_origins_list(self) -> list[str]:
        raw = (self.cors_origins or "").strip()
        if not raw:
            return []
        return [o.strip() for o in raw.split(",") if o.strip()]

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")


settings = Settings()
