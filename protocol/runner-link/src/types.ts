import type {
  RUNNER_EVENTS,
  RUNNER_METHODS,
  RunnerEvent,
  RunnerMethod,
  SERVER_METHODS,
  ServerMethod,
} from '@kramahq/runner-protocol';
import type { z } from 'zod';

/** What a caller passes as the params of a method (defaults may be left out). */
export type ParamsIn<M extends ServerMethod | RunnerMethod> = M extends ServerMethod
  ? z.input<(typeof SERVER_METHODS)[M]['params']>
  : M extends RunnerMethod
    ? z.input<(typeof RUNNER_METHODS)[M]['params']>
    : never;

/** What a handler returns as the result of a method (defaults may be left out). */
export type ResultIn<M extends ServerMethod | RunnerMethod> = M extends ServerMethod
  ? z.input<(typeof SERVER_METHODS)[M]['result']>
  : M extends RunnerMethod
    ? z.input<(typeof RUNNER_METHODS)[M]['result']>
    : never;

/** What a caller receives as the result of a method (as parsed, defaults filled in). */
export type ResultOut<M extends ServerMethod | RunnerMethod> = M extends ServerMethod
  ? z.output<(typeof SERVER_METHODS)[M]['result']>
  : M extends RunnerMethod
    ? z.output<(typeof RUNNER_METHODS)[M]['result']>
    : never;

/** A request as a handler sees it: switch on `method` to get typed `params`. */
export type IncomingRequest<M extends ServerMethod | RunnerMethod> = {
  [K in M]: {
    method: K;
    params: K extends ServerMethod
      ? z.output<(typeof SERVER_METHODS)[K]['params']>
      : K extends RunnerMethod
        ? z.output<(typeof RUNNER_METHODS)[K]['params']>
        : never;
  };
}[M];

export type EventDataIn<E extends RunnerEvent> = z.input<(typeof RUNNER_EVENTS)[E]>;

/** An event as the control plane sees it: switch on `event` to get typed `data`. */
export type IncomingEvent = {
  [E in RunnerEvent]: { event: E; data: z.output<(typeof RUNNER_EVENTS)[E]> };
}[RunnerEvent];

/** How a session came about on a connection. */
export type SessionStatus = 'new' | 'resumed' | 'reset';

/** A tiny typed event emitter. */
export class Listeners<E extends Record<string, unknown>> {
  private map = new Map<keyof E, Set<(v: never) => void>>();

  on<K extends keyof E>(event: K, fn: (value: E[K]) => void): () => void {
    let set = this.map.get(event);
    if (!set) this.map.set(event, (set = new Set()));
    set.add(fn as (v: never) => void);
    return () => set.delete(fn as (v: never) => void);
  }

  emit<K extends keyof E>(event: K, value: E[K]): void {
    for (const fn of [...(this.map.get(event) ?? [])]) (fn as (v: E[K]) => void)(value);
  }
}
