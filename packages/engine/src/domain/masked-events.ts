import type { EventLog, OrgScoped } from '../ports/index.js';
import type { Redactor } from './redactor.js';

/**
 * The event log with secrets masked in what is written to it. The transcript has always been masked; the events are the
 * other copy of the same words, which the activity feed and the live view show, so a key a tool prints must not be in them
 * either. Masked before it is stored, so it is in no page, no stream and no backup.
 */
export function maskedEvents(
  events: OrgScoped<EventLog>,
  redactor: Pick<Redactor, 'redact'>,
): OrgScoped<EventLog> {
  return {
    forOrg: (orgId) => {
      const log = events.forOrg(orgId);
      return {
        append: (draft) =>
          log.append(
            draft.data === undefined
              ? draft
              : { ...draft, data: redactor.redact(draft.data).value },
          ),
        read: (o) => log.read(o),
        subscribe: (listener, topics) => log.subscribe(listener, topics),
        latestCursor: () => log.latestCursor(),
      };
    },
  };
}
