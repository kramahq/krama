import { Link } from '@tanstack/react-router';
import { Hourglass } from 'lucide-react';
import { Card, EmptyState, Page, PageHeader, buttonStyle } from '@/components/ui/primitives';

/** A screen that is in the design and the navigation but not built yet. It says so, and says what comes. */
export function Placeholder({
  title,
  sub,
  children,
}: {
  title: string;
  sub: string;
  task: string;
  children: string;
}) {
  return (
    <Page>
      <PageHeader title={title} sub={sub} />
      <Card>
        <EmptyState
          icon={<Hourglass aria-hidden />}
          title="Not built in this preview yet"
          action={
            <Link to="/" className={buttonStyle()}>
              Go to Home
            </Link>
          }
        >
          {children}
        </EmptyState>
      </Card>
    </Page>
  );
}
