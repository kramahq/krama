import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { adoptTokenFromUrl, authCaches } from '@/api/auth';
import { LiveProvider } from '@/api/live';
import { ApiError } from '@kramahq/sdk';
import { AuthGate } from '@/app/auth-gate';
import { ProjectProvider } from '@/app/project';
import { createAppRouter } from '@/app/router';
import { initTheme } from '@/app/theme';
import { GlassSurfaceProvider } from '@/components/liquid-glass';
import { ToastProvider } from '@/components/ui/toast';
import './styles.css';

initTheme();
// Before anything else, so a token in the address is kept and gone from the address bar before the router reads it.
adoptTokenFromUrl();

const queryClient = new QueryClient({
  ...authCaches(),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      // A missing or forbidden thing will not appear by asking again; an unreachable server might.
      retry: (count, error) =>
        error instanceof ApiError && error.status >= 400 && error.status < 500 ? false : count < 2,
    },
  },
});
const router = createAppRouter(queryClient);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* `liquid` and not the kit's default `hybrid`: on Windows the browser needs some 25 seconds to prepare that one
        on a first visit, with the page frozen, and 2 for this one. */}
    <GlassSurfaceProvider surface="liquid">
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AuthGate>
            <LiveProvider>
              <ProjectProvider>
                <RouterProvider router={router} />
              </ProjectProvider>
            </LiveProvider>
          </AuthGate>
        </ToastProvider>
      </QueryClientProvider>
    </GlassSurfaceProvider>
  </StrictMode>,
);
