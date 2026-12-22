import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'SIGNAL — a crowd-sourced Wi-Fi field atlas',
  description:
    'Open this page on any device and it keeps measuring download speed, latency and jitter, then shares the result on a live Wi-Fi quality heatmap that everyone sees.',
  applicationName: 'SIGNAL',
  openGraph: {
    title: 'SIGNAL — a crowd-sourced Wi-Fi field atlas',
    description:
      'Every device is a Wi-Fi sensor. Open the page and it quietly tests your connection, then adds it to a shared heatmap.',
    type: 'website',
    siteName: 'SIGNAL',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'SIGNAL — a crowd-sourced Wi-Fi field atlas',
    description: 'Every device is a Wi-Fi sensor.',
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
