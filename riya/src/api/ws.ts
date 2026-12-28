import { getStoredToken } from './client';
import type { CapabilityState, EventEnvelope } from './types';

export type WsStatusListener = (state: CapabilityState) => void;
export type WsEventListener = (event: EventEnvelope) => void;

export class RiyaWebSocketClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private retryDelayMs = 1500;
  private intentionallyClosed = false;
  private state: CapabilityState = 'UNAVAILABLE';
  private statusListeners = new Set<WsStatusListener>();
  private eventListeners = new Set<WsEventListener>();
  private seenIds = new Set<string>();

  private setState(next: CapabilityState): void {
    this.state = next;
    this.statusListeners.forEach((cb) => cb(next));
  }

  getState(): CapabilityState {
    return this.state;
  }

  onStatus(cb: WsStatusListener): () => void {
    this.statusListeners.add(cb);
    cb(this.state);
    return () => this.statusListeners.delete(cb);
  }

  onEvent(cb: WsEventListener): () => void {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }

  connect(): void {
    const token = getStoredToken();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.intentionallyClosed = false;
    this.setState('CONNECTING');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Prefer HttpOnly session cookie (no token in URL); fall back only if session token is explicitly set.
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    const url = `${proto}//${window.location.host}/api/v1/ws${query}`;

    try {
      const sock = new WebSocket(url);
      this.ws = sock;

      sock.onopen = () => {
        this.retryDelayMs = 1500;
        this.setState('LIVE');
      };

      sock.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as EventEnvelope;
          if (!msg || !msg.event_id) return;
          if (msg.event_type === 'connection.heartbeat') return;
          if (this.seenIds.has(msg.event_id)) return;
          this.seenIds.add(msg.event_id);
          if (this.seenIds.size > 500) {
            const first = this.seenIds.values().next().value;
            if (first) this.seenIds.delete(first);
          }
          this.eventListeners.forEach((cb) => cb(msg));
        } catch {
          // ignore malformed frames
        }
      };

      sock.onclose = (ev) => {
        this.ws = null;
        if (this.intentionallyClosed) {
          this.setState('UNAVAILABLE');
          return;
        }
        if (ev.code === 4001) {
          this.setState('ERROR');
          return;
        }
        this.setState('DEGRADED');
        this.scheduleReconnect();
      };

      sock.onerror = () => {
        this.setState('DEGRADED');
      };
    } catch {
      this.setState('ERROR');
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.intentionallyClosed) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 1.8, 15000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  disconnect(): void {
    this.intentionallyClosed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000);
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setState('UNAVAILABLE');
  }
}

export const riyaWs = new RiyaWebSocketClient();
