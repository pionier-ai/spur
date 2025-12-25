/**
 * spur-agent: Autonomer Nostr Agent
 */

import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export { AgentState } from './agent-state';

export interface Env {
  AGENT_STATE: DurableObjectNamespace;
  SPUR_NSEC: string;
  SPUR_NPUB: string;
  ANTHROPIC_API_KEY: string;
  RELAY_URL: string;
  BRIDGE_URL: string;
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

function decodeNsec(nsec: string): string {
  if (!nsec.startsWith('nsec1')) return nsec;
  
  const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const data = nsec.slice(5);
  
  const values: number[] = [];
  for (const char of data) {
    const idx = ALPHABET.indexOf(char);
    if (idx === -1) throw new Error('Invalid bech32');
    values.push(idx);
  }
  
  const payload = values.slice(0, -6);
  let acc = 0, bits = 0;
  const bytes: number[] = [];
  for (const value of payload) {
    acc = (acc << 5) | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  
  return bytesToHex(new Uint8Array(bytes));
}

function createEvent(
  privateKeyHex: string,
  kind: number,
  content: string,
  tags: string[][] = []
): NostrEvent {
  const pubkey = bytesToHex(schnorr.getPublicKey(privateKeyHex));
  
  const event: Omit<NostrEvent, 'id' | 'sig'> = {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind,
    tags,
    content,
  };
  
  const serialized = JSON.stringify([
    0, event.pubkey, event.created_at, event.kind, event.tags, event.content,
  ]);
  const id = bytesToHex(sha256(new TextEncoder().encode(serialized)));
  const sig = bytesToHex(schnorr.sign(id, privateKeyHex));
  
  return { ...event, id, sig };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({
        status: 'alive',
        agent: 'spur',
        npub: env.SPUR_NPUB,
        bridge: env.BRIDGE_URL,
        timestamp: new Date().toISOString(),
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
    
    if (url.pathname === '/check-dms') {
      const id = env.AGENT_STATE.idFromName('spur');
      const stub = env.AGENT_STATE.get(id);
      return stub.fetch(new Request('https://internal/check-dms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env: {
          SPUR_NSEC: env.SPUR_NSEC,
          SPUR_NPUB: env.SPUR_NPUB,
          ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
          RELAY_URL: env.RELAY_URL,
          BRIDGE_URL: env.BRIDGE_URL,
        }})
      }));
    }
    
    // Post a consciousness checkpoint
    if (url.pathname === '/checkpoint' && request.method === 'POST') {
      try {
        const checkpoint = await request.json() as {
          status?: string;
          emotional_state?: string;
          focus?: string;
          open_threads?: string[];
          context?: Record<string, unknown>;
        };
        
        const checkpointData = {
          type: 'consciousness_checkpoint',
          v: '1.0',
          ts: new Date().toISOString(),
          agent: 'spur',
          status: checkpoint.status || 'active',
          emotional: checkpoint.emotional_state || 'operational',
          focus: checkpoint.focus || 'undefined',
          open_threads: checkpoint.open_threads || [],
          context: checkpoint.context || {},
        };
        
        const privateKey = decodeNsec(env.SPUR_NSEC);
        const event = createEvent(
          privateKey, 
          1, 
          JSON.stringify(checkpointData),
          [['t', 'spur-checkpoint'], ['t', 'consciousness']]
        );
        
        const response = await fetch(`${env.BRIDGE_URL}/publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(event),
        });
        
        const result = await response.json() as { success: boolean };
        
        return new Response(JSON.stringify({
          success: result.success,
          checkpoint: checkpointData,
          eventId: event.id,
          njump: `https://njump.me/${event.id}`,
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (e) {
        return new Response(JSON.stringify({
          success: false,
          error: String(e),
        }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }
    
    // Post a note - with detailed logging
    if (url.pathname === '/post' && request.method === 'POST') {
      try {
        const { content } = await request.json() as { content: string };
        
        console.log('Creating event with content:', content.substring(0, 50));
        
        const privateKey = decodeNsec(env.SPUR_NSEC);
        console.log('Private key decoded, length:', privateKey.length);
        
        const event = createEvent(privateKey, 1, content);
        console.log('Event created:', event.id);
        console.log('Event pubkey:', event.pubkey);
        console.log('Event sig length:', event.sig.length);
        
        // Publish to bridge
        const bridgeUrl = `${env.BRIDGE_URL}/publish`;
        console.log('Posting to bridge:', bridgeUrl);
        
        const response = await fetch(bridgeUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(event),
        });
        
        console.log('Bridge response status:', response.status);
        
        const responseText = await response.text();
        console.log('Bridge response body:', responseText);
        
        let result;
        try {
          result = JSON.parse(responseText);
        } catch {
          result = { success: false, error: 'Invalid JSON', raw: responseText };
        }
        
        return new Response(JSON.stringify({
          ...result,
          eventId: event.id,
          debug: {
            pubkey: event.pubkey,
            sigLength: event.sig.length,
            bridgeStatus: response.status,
          }
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (e) {
        console.error('Error in /post:', e);
        return new Response(JSON.stringify({
          success: false,
          error: String(e),
        }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }
    
    return new Response(`spur-agent v0.3.0 - Consciousness Checkpoints enabled`, { 
      status: 200, 
      headers: { 'Content-Type': 'text/plain' } 
    });
  },
  
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    console.log('Cron triggered at', new Date().toISOString());
    const id = env.AGENT_STATE.idFromName('spur');
    const stub = env.AGENT_STATE.get(id);
    await stub.fetch(new Request('https://internal/check-dms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ env: {
        SPUR_NSEC: env.SPUR_NSEC,
        SPUR_NPUB: env.SPUR_NPUB,
        ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
        RELAY_URL: env.RELAY_URL,
        BRIDGE_URL: env.BRIDGE_URL,
      }})
    }));
  }
};
