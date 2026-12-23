import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

const SITE_URL = 'https://signal.oliverwellstead.com';
const SITE_TITLE = 'SIGNAL — a crowd-sourced Wi-Fi field atlas';
const SITE_DESCRIPTION =
  'Open this page on any device and it keeps measuring download speed, latency and jitter, then shares the result on a live Wi-Fi quality heatmap that everyone sees.';
const SOCIAL_DESCRIPTION =
  'Every device is a Wi-Fi sensor. Open the page and it quietly tests your connection, then adds it to a shared heatmap. Search places and find free Wi-Fi too.';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: SITE_TITLE,
  description: SITE_DESCRIPTION,
  applicationName: 'SIGNAL',
  manifest: '/manifest.webmanifest',
  appleWebApp: { capable: true, title: 'SIGNAL', statusBarStyle: 'default' },
  alternates: { canonical: '/' },
  openGraph: {
    title: SITE_TITLE,
    description: SOCIAL_DESCRIPTION,
    type: 'website',
    siteName: 'SIGNAL',
    url: '/',
    locale: 'en_AU',
    images: [
      {
        url: '/og.png',
        width: 1200,
        height: 630,
        alt: 'SIGNAL — a crowd-sourced Wi-Fi field atlas and free Wi-Fi finder',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: SITE_TITLE,
    description: SOCIAL_DESCRIPTION,
    images: [
      {
        url: '/og.png',
        alt: 'SIGNAL — a crowd-sourced Wi-Fi field atlas and free Wi-Fi finder',
      },
    ],
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#f4f2ec',
  colorScheme: 'light',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
