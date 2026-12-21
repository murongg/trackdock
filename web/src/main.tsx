import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from 'next-themes';
import { AppI18nProvider, preloadInitialLocale } from '@/lib/app-i18n';
import { App } from './App';
import './styles.css';

void preloadInitialLocale().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
        <AppI18nProvider>
          <App />
        </AppI18nProvider>
      </ThemeProvider>
    </StrictMode>,
  );
});
