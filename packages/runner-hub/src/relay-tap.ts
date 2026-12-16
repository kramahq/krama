import type { Transcript } from '@kramahq/engine';
import type { RelayTap } from './relay.js';

/**
 * A relay tap that writes every call the hub relays between two agents to the run's transcript, as the protocol
 * carried it (ADR-0013, ADR-0035). It is the same record the gateway's tap makes of Krama's own calls, with both ends
 * named: the calling agent and the called one, the runner each is on, and the organisation of the run, which comes from
 * the hub's own record of the calling agent. It does not wait for the write, so a stream is not slowed, and a relayed
 * request is written once (`relay:<call>:<n>`).
 */
export function createRelayTap(
  transcriptOf: Transcript | ((runId: string, orgId: string) => Transcript | undefined),
): RelayTap {
  return (e) => {
    const transcript =
      typeof transcriptOf === 'function' ? transcriptOf(e.runId, e.orgId) : transcriptOf;
    if (!transcript) return;
    // Krama saw this agent get work: silence from it afterwards is a finding, as for a call Krama made itself.
    if (e.kind === 'request' && e.replay === 'never')
      transcript.noteActivity(e.runId, e.callee.agentInstanceId);
    const speaker = e.direction === 'out' ? e.caller : e.callee;
    void transcript
      .record({
        runId: e.runId,
        actor: { type: 'agent', id: speaker.agentInstanceId, instanceId: speaker.agentInstanceId },
        kind: `a2a.${e.kind}`,
        source: 'gateway-tap',
        sourceEventId: `relay:${e.callId}:${e.index}`,
        correlation: {
          orgId: e.orgId,
          callerAgentId: e.caller.agentInstanceId,
          calleeAgentId: e.callee.agentInstanceId,
          ...(e.messageId ? { messageId: e.messageId } : {}),
        },
        payload: {
          direction: e.direction,
          via: 'runner-relay',
          orgId: e.orgId,
          caller: e.caller,
          callee: e.callee,
          callId: e.callId,
          requestId: e.requestId,
          replay: e.replay,
          ...(e.rpc ? { rpc: e.rpc } : {}),
          ...(e.messageId ? { messageId: e.messageId } : {}),
          body: e.body,
        },
      })
      .catch(() => undefined);
  };
}
