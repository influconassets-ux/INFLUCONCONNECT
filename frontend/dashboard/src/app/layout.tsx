import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

import '@influcon/web/base.css';
import './dashboard.css';

export const metadata: Metadata = {
  title: 'Inbox — InfluCon Connect',
  description: 'Answer customers across WhatsApp and website chat in one place.',
  // Staff screens show customer conversations; keep them out of search.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // The counter tablet is often in bright daylight; let the browser pick.
  themeColor: '#1b2a23',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
