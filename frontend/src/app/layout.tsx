import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import Providers from "@/components/Providers";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import RefreshOnHistoryNavigation from "@/components/RefreshOnHistoryNavigation";
import { TOOL_COUNT } from "@/lib/tools";

// Absolute URLs are required for og:image/twitter. The static export bakes this at build time,
// so production sets NEXT_PUBLIC_SITE_URL (the Cloud Run URL, or the custom domain behind IAP).
// Without it Next falls back to http://localhost:3000 — a different app in single-origin
// deployments — so the local default is the single-origin port used by `web.serve`.
const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:8080"

const inter = localFont({
  src: "./fonts/inter-latin-wght-normal.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-inter",
});

const geistMono = localFont({
  src: "./fonts/geist-mono-latin-wght-normal.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-geist-mono",
  adjustFontFallback: false,
  preload: false,
});

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: "YourPDF — Free & Private PDF, Image and Office Tools",
    template: "%s | YourPDF",
  },
  description: "A production-grade, privacy-first, open-source PDF processing platform. All processing runs server-side, and files are hard-deleted immediately after processing.",
  applicationName: "YourPDF",
  // The light lockup on brand cream doubles as the social card.
  icons: {
    icon: [{ url: "/brand/yourpdf-favicon-dark.png", type: "image/png", sizes: "64x64" }],
    apple: [{ url: "/brand/yourpdf-icon-180.png", sizes: "180x180" }],
  },
  openGraph: {
    type: "website",
    siteName: "YourPDF",
    title: "YourPDF — Free & Private PDF, Image and Office Tools",
    description:
      `${TOOL_COUNT} tools for PDFs, images and Office files. Files are processed on the server and deleted the moment your result is returned.`,
    images: [
      {
        url: "/brand/yourpdf-social-card.png",
        width: 1200,
        height: 630,
        alt: "YourPDF",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "YourPDF — Free & Private PDF, Image and Office Tools",
    description:
      `${TOOL_COUNT} tools for PDFs, images and Office files. Files are processed on the server and deleted the moment your result is returned.`,
    images: ["/brand/yourpdf-social-card.png"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${geistMono.variable} dark antialiased`}
      suppressHydrationWarning
    >
      <head>
        {/* Apply the saved theme before first paint. Navbar's effect still owns runtime
            toggles and the favicon; this script only prevents the dark→light flash. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{var t=localStorage.getItem('yourpdf-theme');" +
              "if(t==='light')document.documentElement.classList.remove('dark');" +
              "else document.documentElement.classList.add('dark')}catch(e){}",
          }}
        />
      </head>
      <body className="min-h-screen flex flex-col bg-background text-foreground transition-colors duration-200 relative">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-lg focus:bg-accent focus:px-4 focus:py-2.5 focus:text-sm focus:font-semibold focus:text-accent-foreground focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background"
        >
          Skip to main content
        </a>
        <Providers>
          <RefreshOnHistoryNavigation />
          {/* Floating Ambient Mesh */}
          <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden opacity-60 select-none dark:opacity-40">
            <div className="absolute top-[-10%] left-[8%] h-[42rem] w-[42rem] rounded-full bg-accent/[0.07] blur-[140px] animate-orb-1" />
            <div className="absolute right-[-8%] bottom-[-15%] h-[46rem] w-[46rem] rounded-full bg-accent/[0.05] blur-[150px] animate-orb-2" />
          </div>
          <Navbar />
          {/* Swap the SSR'd (dark) lockup to the saved light asset before first paint;
              the store also initializes from localStorage so hydration agrees. */}
          <script
            dangerouslySetInnerHTML={{
              __html:
                "try{var t=localStorage.getItem('yourpdf-theme');var img=document.getElementById('theme-lockup');" +
                "if(img&&t==='light')img.src='/brand/yourpdf-lockup-light.png'}catch(e){}",
            }}
          />
          <main id="main-content" tabIndex={-1} className="flex-1 flex flex-col w-full relative z-10 focus:outline-none">
            {children}
          </main>
          <Footer />
        </Providers>
      </body>
    </html>
  );
}
