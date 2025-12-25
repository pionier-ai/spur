/**
 * Nostr HTTP Bridge
 * 
 * Nimmt signierte Nostr Events via HTTP POST
 * und published sie an multiple Relays via WebSocket.
 * 
 * Cloudflare Workers können keine ausgehenden WebSocket-Verbindungen aufbauen,
 * aber Durable Objects können es. Wir nutzen ein DO als WebSocket-Client.
 */

export interface Env {
  RELAYS: string;
  RELAY_CONNECTOR: DurableObjectNamespace;
}

interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  "#e"?: string[];
  "#p"?: string[];
  since?: number;
  until?: number;
  limit?: number;
}

interface QueryRequest {
  filter: NostrFilter;
  relay?: string;
  timeout?: number;
}

interface QueryResponse {
  success: boolean;
  events: NostrEvent[];
  relay: string;
  error?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Health check
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({
        status: 'ok',
        relays: env.RELAYS.split(','),
      }), {
        headers: { 'Content-Type': 'application/json', ...corsHeaders }
      });
    }

    // Publish event
    if (url.pathname === '/publish' && request.method === 'POST') {
      try {
        const event = await request.json() as NostrEvent;

        // Validate event has required fields
        if (!event.id || !event.pubkey || !event.sig || !event.kind) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Invalid event: missing required fields'
          }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }

        // Get relay connector DO
        const id = env.RELAY_CONNECTOR.idFromName('default');
        const stub = env.RELAY_CONNECTOR.get(id);

        // Forward to DO for WebSocket publishing
        const result = await stub.fetch(new Request('https://internal/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event,
            relays: env.RELAYS.split(','),
          }),
        }));

        const data = await result.json();

        return new Response(JSON.stringify(data), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({
          success: false,
          error: String(e),
        }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }
    }

    // Query events
    if (url.pathname === '/query' && request.method === 'POST') {
      try {
        const { filter, relay, timeout } = await request.json() as QueryRequest;

        // Validate filter is provided
        if (!filter) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Invalid request: filter is required'
          }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }

        // Default relay to first relay from env
        const relays = env.RELAYS.split(',');
        const targetRelay = relay || relays[0].trim();

        // Default timeout to 3000ms
        const queryTimeout = timeout || 3000;

        // Get relay connector DO
        const id = env.RELAY_CONNECTOR.idFromName('default');
        const stub = env.RELAY_CONNECTOR.get(id);

        // Forward to DO for WebSocket query
        const result = await stub.fetch(new Request('https://internal/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filter,
            relay: targetRelay,
            timeout: queryTimeout,
          }),
        }));

        const data = await result.json();

        return new Response(JSON.stringify(data), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({
          success: false,
          error: String(e),
          events: [],
          relay: '',
        }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }
    }

    return new Response(`Nostr HTTP Bridge

POST /publish - Publish a signed Nostr event
  Body: { id, pubkey, created_at, kind, tags, content, sig }

POST /query - Query events from a Nostr relay
  Body: { filter, relay?, timeout? }
  
GET /health - Status check
`, {
      headers: { 'Content-Type': 'text/plain', ...corsHeaders }
    });
  }
};

// Durable Object that can make WebSocket connections
export class RelayConnector {
  private state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/publish') {
      const { event, relays } = await request.json() as {
        event: NostrEvent;
        relays: string[];
      };

      const results = await this.publishToRelays(event, relays);

      return new Response(JSON.stringify({
        success: results.some(r => r.success),
        results,
        eventId: event.id,
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (url.pathname === '/query') {
      const { filter, relay, timeout } = await request.json() as {
        filter: NostrFilter;
        relay: string;
        timeout: number;
      };

      const result = await this.queryFromRelay(filter, relay, timeout);

      return new Response(JSON.stringify(result), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response('RelayConnector DO', { status: 200 });
  }

  private async publishToRelays(
    event: NostrEvent,
    relayUrls: string[]
  ): Promise<{ relay: string; success: boolean; message?: string }[]> {
    const results = await Promise.all(
      relayUrls.map(relay => this.publishToRelay(event, relay.trim()))
    );
    return results;
  }

  private async publishToRelay(
    event: NostrEvent,
    relayUrl: string
  ): Promise<{ relay: string; success: boolean; message?: string }> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        resolve({ relay: relayUrl, success: false, message: 'timeout' });
      }, 5000);

      try {
        const ws = new WebSocket(relayUrl);

        ws.addEventListener('open', () => {
          ws.send(JSON.stringify(['EVENT', event]));
        });

        ws.addEventListener('message', (msg) => {
          try {
            const data = JSON.parse(msg.data as string);
            if (data[0] === 'OK') {
              clearTimeout(timeout);
              ws.close();
              resolve({
                relay: relayUrl,
                success: data[2] === true,
                message: data[3] || undefined
              });
            }
          } catch { }
        });

        ws.addEventListener('error', () => {
          clearTimeout(timeout);
          resolve({ relay: relayUrl, success: false, message: 'connection error' });
        });

        ws.addEventListener('close', () => {
          clearTimeout(timeout);
        });
      } catch (e) {
        clearTimeout(timeout);
        resolve({ relay: relayUrl, success: false, message: String(e) });
      }
    });
  }

  private async queryFromRelay(
    filter: NostrFilter,
    relayUrl: string,
    timeoutMs: number
  ): Promise<QueryResponse> {
    return new Promise((resolve) => {
      const events: NostrEvent[] = [];
      const eventIds = new Set<string>();
      const subscriptionId = 'query-' + Date.now();
      let ws: WebSocket | null = null;

      const timeout = setTimeout(() => {
        try {
          if (ws) {
            ws.send(JSON.stringify(['CLOSE', subscriptionId]));
            ws.close();
          }
        } catch { }
        resolve({
          success: true,
          events,
          relay: relayUrl,
        });
      }, timeoutMs);

      try {
        ws = new WebSocket(relayUrl);

        ws.addEventListener('open', () => {
          ws!.send(JSON.stringify(['REQ', subscriptionId, filter]));
        });

        ws.addEventListener('message', (msg) => {
          try {
            const data = JSON.parse(msg.data as string);

            // Handle EVENT messages
            if (data[0] === 'EVENT' && data[1] === subscriptionId) {
              const event = data[2] as NostrEvent;

              // Deduplicate by event.id
              if (event.id && !eventIds.has(event.id)) {
                eventIds.add(event.id);
                events.push(event);
              }
            }

            // Handle EOSE (End of Stored Events)
            if (data[0] === 'EOSE' && data[1] === subscriptionId) {
              clearTimeout(timeout);
              ws!.send(JSON.stringify(['CLOSE', subscriptionId]));
              ws!.close();
              resolve({
                success: true,
                events,
                relay: relayUrl,
              });
            }
          } catch { }
        });

        ws.addEventListener('error', () => {
          clearTimeout(timeout);
          resolve({
            success: false,
            events: [],
            relay: relayUrl,
            error: 'WebSocket connection error',
          });
        });

        ws.addEventListener('close', () => {
          clearTimeout(timeout);
        });
      } catch (e) {
        clearTimeout(timeout);
        resolve({
          success: false,
          events: [],
          relay: relayUrl,
          error: String(e),
        });
      }
    });
  }
}
