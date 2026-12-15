import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { authCaches } from '@/api/auth';
import { LiveProvider } from '@/api/live';
import { AuthGate } from '@/app/auth-gate';
import { ProjectProvider } from '@/app/project';
import { createAppRouter } from '@/app/router';
import { ToastProvider } from '@/components/ui/toast';

/** The real app, on an in-memory history, with the API mocked (see api-mock.ts). */
export function renderApp(path: string, opts: { token?: string | null } = {}) {
  // Signed in unless the test says otherwise (`token: null`): most screens are tested behind the sign-in.
  if (opts.token !== null && !localStorage.getItem('krama.token'))
    localStorage.setItem('krama.token', opts.token ?? 'test-token');
  const qc = new QueryClient({
    ...authCaches(),
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  });
  const router = createAppRouter(qc, createMemoryHistory({ initialEntries: [path] }));
  const utils = render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <AuthGate>
          <LiveProvider>
            <ProjectProvider>
              <RouterProvider router={router} />
            </ProjectProvider>
          </LiveProvider>
        </AuthGate>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...utils, router, qc };
}
