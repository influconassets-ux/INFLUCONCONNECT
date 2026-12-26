import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

import '@influcon/web/base.css';
import './console.css';

export const metadata: Metadata = {
  title: 'Console — InfluCon Connect',
  description: "InfluCon's own console: customers, support access, health and usage.",
  // Lists every business on the platform. Never indexed, never followed.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#1b2a23',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
