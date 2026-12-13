'use client'

import { useEffect } from 'react'

interface GlobalErrorProps {
  error: Error & { digest?: string }
  reset: () => void
}

const THEME_INIT_SCRIPT =
  "try{var t=localStorage.getItem('yourpdf-theme');" +
  "if(t==='light')document.documentElement.classList.remove('dark');" +
  "else document.documentElement.classList.add('dark')}catch(e){}"

const LOCKUP_SYNC_SCRIPT =
  "try{var t=localStorage.getItem('yourpdf-theme');var img=document.getElementById('theme-lockup');" +
  "if(img&&t==='light'){img.src='/brand/yourpdf-lockup-light.png';img.width=414}}catch(e){}"

export default function GlobalError({ reset }: GlobalErrorProps) {
  useEffect(() => {
    try {
      const isLight = localStorage.getItem('yourpdf-theme') === 'light'
      document.documentElement.classList.toggle('dark', !isLight)
      const img = document.getElementById('theme-lockup') as HTMLImageElement | null
      if (img) {
        img.setAttribute(
          'src',
          isLight ? '/brand/yourpdf-lockup-light.png' : '/brand/yourpdf-lockup-dark.png',
        )
        img.width = isLight ? 414 : 428
      }
    } catch {
      document.documentElement.classList.add('dark')
    }
  }, [])

  const handleReload = () => {
    if (typeof window !== 'undefined') {
      window.location.reload()
      return
    }
    reset()
  }

  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Something went wrong — YourPDF</title>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <style>{`
          :root {
            color-scheme: light;
            --background: #f5f2eb;
            --foreground: #1f211f;
            --surface: #faf8f3;
            --surface-2: #efece4;
            --border: #e2ddd2;
            --accent: #9f4520;
            --accent-hover: #8a3b1a;
            --accent-foreground: #fff8f3;
            --ring: #d46537;
            --muted: #5c5f5b;
            --danger: #b3261e;
            --danger-subtle: rgba(179, 38, 30, 0.09);
            --danger-border: rgba(179, 38, 30, 0.25);
            --shadow-lg: 0 12px 32px -12px rgba(74, 60, 38, 0.18);
          }
          .dark {
            color-scheme: dark;
            --background: #161614;
            --foreground: #f3f0e8;
            --surface: #1f1e1c;
            --surface-2: #292825;
            --border: #33312d;
            --accent: #e07a4f;
            --accent-hover: #eb8960;
            --accent-foreground: #161614;
            --ring: #e07a4f;
            --muted: #a39f95;
            --danger: #f87171;
            --danger-subtle: rgba(248, 113, 113, 0.12);
            --danger-border: rgba(248, 113, 113, 0.3);
            --shadow-lg: 0 16px 40px -12px rgba(0, 0, 0, 0.6);
          }
          *, *::before, *::after { box-sizing: border-box; }
          html, body {
            margin: 0;
            padding: 0;
            min-height: 100%;
            background-color: var(--background);
            color: var(--foreground);
            font-family: "Inter", "Geist", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            -webkit-font-smoothing: antialiased;
          }
          .yp-btn-primary:hover { background-color: var(--accent-hover) !important; }
          .yp-btn-secondary:hover { background-color: var(--surface-2) !important; }
          .yp-focus:focus-visible {
            outline: 2px solid var(--ring);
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
          backgroundColor: 'var(--background)',
          color: 'var(--foreground)',
        }}
      >
        <main
          role="alert"
          style={{
            width: '100%',
            maxWidth: '34rem',
            borderRadius: '1rem',
            border: '1px solid var(--border)',
            backgroundColor: 'var(--surface)',
            padding: '2.5rem 2rem',
            textAlign: 'center',
            boxShadow: 'var(--shadow-lg)',
          }}
        >
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '1.75rem',
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              id="theme-lockup"
              src="/brand/yourpdf-lockup-dark.png"
              alt="YourPDF"
              width={428}
              height={140}
              suppressHydrationWarning
              style={{ height: '2rem', width: 'auto' }}
            />
            <script dangerouslySetInnerHTML={{ __html: LOCKUP_SYNC_SCRIPT }} />
          </div>

          <div
            style={{
              width: '3.5rem',
              height: '3.5rem',
              margin: '0 auto 1.25rem',
              borderRadius: '1rem',
              border: '1px solid var(--danger-border)',
              backgroundColor: 'var(--danger-subtle)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--danger)',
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
              color: 'var(--accent)',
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
              color: 'var(--foreground)',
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
              color: 'var(--muted)',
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
                backgroundColor: 'var(--accent)',
                color: 'var(--accent-foreground)',
                fontSize: '0.875rem',
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'background-color 150ms ease',
              }}
            >
              Reload page
            </button>
            {/* Full document navigation is intentional here: RootLayout has crashed, so Next.js client routing may be unavailable. */}
            <a
              href="/tools/"
              className="yp-btn-secondary yp-focus"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.5rem',
                height: '2.75rem',
                padding: '0 1.5rem',
                borderRadius: '0.5rem',
                border: '1px solid var(--border)',
                backgroundColor: 'var(--surface)',
                color: 'var(--foreground)',
                fontSize: '0.875rem',
                fontWeight: 600,
                textDecoration: 'none',
                transition: 'background-color 150ms ease',
              }}
            >
              Browse tools
            </a>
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
                border: '1px solid var(--border)',
                backgroundColor: 'var(--surface)',
                color: 'var(--foreground)',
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
