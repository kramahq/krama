import { Button, Notice } from '@/components/ui/primitives';

/** What a person wrote and the server refused: why, and what to do with the words, which are still there. */
export function NotSaved({
  refused,
}: {
  refused: { error: string; retry: () => void; forget: () => void } | undefined;
}) {
  if (!refused) return null;
  return (
    <Notice
      tone="bad"
      title="This is not saved"
      action={
        <>
          <Button size="sm" onClick={refused.retry}>
            Try again
          </Button>
          <Button size="sm" variant="ghost" onClick={refused.forget}>
            Go back to what is saved
          </Button>
        </>
      }
    >
      {refused.error}
    </Notice>
  );
}
