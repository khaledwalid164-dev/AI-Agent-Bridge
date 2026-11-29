import { DurableObject } from 'cloudflare:workers';
import migrations from '../migrations/0001-operational-state.sql';
import slackInbox from '../migrations/0002-slack-inbox.sql';
import { handleIngress } from './ingress.mjs';

export class BridgeState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(migrations);
    this.ctx.storage.sql.exec(slackInbox);
  }

  recordSlackEvent(event) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO slack_inbox (event_id, event_json, received_at) VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING',
      event.eventId, JSON.stringify(event), Date.now(),
    );
    return result.rowsWritten > 0;
  }

  claimEvent(eventId, source) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO inbound_events (transport, event_id, received_at) VALUES (?, ?, ?) ON CONFLICT (transport, event_id) DO NOTHING',
      source, eventId, Date.now(),
    );
    return result.rowsWritten > 0;
  }
}

export default { fetch: handleIngress };
