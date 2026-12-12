'use client'

interface GlobalErrorProps {
  error: Error & { digest?: string }
  reset: () => void
}

export default function GlobalError({ reset }: GlobalErrorProps) {
  const handleReload = () => {
    if (typeof window !== 'undefined') {
      window.location.reload()
      return
    }
    reset()
  }

  return (
    <html lang="en" className="dark">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Something went wrong — YourPDF</title>
        <style>{`
          *, *::before, *::after { box-sizing: border-box; }
          html, body {
            margin: 0;
            padding: 0;
            min-height: 100%;
            background-color: #161614;
            color: #f3f0e8;
            font-family: "Inter", "Geist", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            -webkit-font-smoothing: antialiased;
          }
          .yp-btn-primary:hover { background-color: #eb8960 !important; }
          .yp-btn-secondary:hover { background-color: #292825 !important; }
          .yp-focus:focus-visible {
            outline: 2px solid #e07a4f;
            outline-offset: 2px;
          }
        `}</style>
      </head>
      <body
        style={{
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '2.5rem 1.25rem',
          backgroundColor: '#161614',
          color: '#f3f0e8',
        }}
      >
        <main
          role="alert"
          style={{
            width: '100%',
            maxWidth: '34rem',
            borderRadius: '1rem',
            border: '1px solid #33312d',
            backgroundColor: '#1f1e1c',
            padding: '2.5rem 2rem',
            textAlign: 'center',
            boxShadow: '0 16px 40px -12px rgba(0, 0, 0, 0.6)',
          }}
        >
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.5rem',
              marginBottom: '1.75rem',
              fontSize: '0.9375rem',
              fontWeight: 600,
              letterSpacing: '-0.01em',
              color: '#f3f0e8',
            }}
          >
            <svg
              width="24"
              height="24"
              viewBox="0 0 28 28"
              fill="none"
              aria-hidden="true"
            >
              <path d="M5 4L14 14L23 4H18.5L14 9.5L9.5 4H5Z" fill="#e07a4f" />
              <path d="M11.5 12.5L14 15.2L16.5 12.5V24H11.5V12.5Z" fill="#eb8960" />
            </svg>
            <span>
              Your<span style={{ color: '#e07a4f' }}>PDF</span>
            </span>
          </div>

          <div
            style={{
              width: '3.5rem',
              height: '3.5rem',
              margin: '0 auto 1.25rem',
              borderRadius: '1rem',
              border: '1px solid rgba(248, 113, 113, 0.3)',
              backgroundColor: 'rgba(248, 113, 113, 0.12)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#f87171',
            }}
          >
            <svg
              width="26"
              height="26"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
              <path d="M12 9v4" />
              <path d="M12 17h.01" />
            </svg>
          </div>

          <p
            style={{
              margin: 0,
              fontSize: '0.8125rem',
              fontWeight: 600,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              color: '#e07a4f',
            }}
          >
            Application error
          </p>
          <h1
            style={{
              margin: '0.5rem 0 0',
              fontSize: '1.75rem',
              lineHeight: 1.2,
              fontWeight: 800,
              letterSpacing: '-0.02em',
              color: '#f3f0e8',
            }}
          >
            Something went wrong
          </h1>
          <p
            style={{
              margin: '0.75rem auto 0',
              maxWidth: '26rem',
              fontSize: '0.9375rem',
              lineHeight: 1.6,
              color: '#a39f95',
            }}
          >
            YourPDF hit an unexpected problem while loading the page. Reload to start fresh, or return to the home page.
          </p>

          <div
            style={{
              marginTop: '1.75rem',
              display: 'flex',
              flexWrap: 'wrap',
              gap: '0.75rem',
              justifyContent: 'center',
            }}
          >
            <button
              type="button"
              onClick={handleReload}
              className="yp-btn-primary yp-focus"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.5rem',
                height: '2.75rem',
                padding: '0 1.5rem',
                borderRadius: '0.5rem',
                border: 'none',
                backgroundColor: '#e07a4f',
                color: '#161614',
                fontSize: '0.875rem',
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'background-color 150ms ease',
              }}
            >
              Reload page
            </button>
            {/* Full document navigation is intentional here: RootLayout has crashed, so Next.js client routing may be unavailable. */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a
              href="/"
              className="yp-btn-secondary yp-focus"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.5rem',
                height: '2.75rem',
                padding: '0 1.5rem',
                borderRadius: '0.5rem',
                border: '1px solid #33312d',
                backgroundColor: '#1f1e1c',
                color: '#f3f0e8',
                fontSize: '0.875rem',
                fontWeight: 600,
                textDecoration: 'none',
                transition: 'background-color 150ms ease',
              }}
            >
              Back to home
            </a>
          </div>
        </main>
      </body>
    </html>
  )
}
