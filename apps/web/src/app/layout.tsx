import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'CloudVision WhatsApp Platform',
  description: 'Multi-tenant WhatsApp platform for Cloud Vision Consultancy (SMC-PVT) LTD.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
