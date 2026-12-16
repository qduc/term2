import type { ReactNode } from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { LanConnection } from '@/components/term2/LanConnection';
import { ThemeProvider } from '../contexts/ThemeContext';
import './globals.css';

export const metadata = {
  title: 'term2 web',
  description: 'term2 agent web client',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><meta name="term2-transport" content="request-v1" /></head>
      <body>
        <ThemeProvider>
          <TooltipProvider>{children}</TooltipProvider>
          <LanConnection />
        </ThemeProvider>
      </body>
    </html>
  );
}
