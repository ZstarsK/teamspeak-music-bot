/**
 * Player controls over the page's open WebSocket. Over HTTP each click opens
 * a new connection through the proxy to the bot's server, which costs an
 * extra round trip (about 0.26 s) before the request even goes out.
 */

export type PlayerControlAction = 'pause' | 'resume' | 'next' | 'prev' | 'volume' | 'mode' | 'seek';

interface PendingControl {
  resolve: (message: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const CONTROL_TIMEOUT_MS = 10_000;

let socket: WebSocket | null = null;
let nextId = 1;
const pending = new Map<number, PendingControl>();

/** Use this socket for controls (null when it closed). */
export function setControlSocket(ws: WebSocket | null): void {
  socket = ws;
  if (!ws) {
    for (const [id, control] of pending) {
      clearTimeout(control.timer);
      control.reject(new Error('WebSocket closed before the control was answered'));
      pending.delete(id);
    }
  }
}

/** Settle the control a controlResult message answers. */
export function handleControlResult(data: { id?: unknown; ok?: unknown; message?: unknown; error?: unknown }): void {
  if (typeof data.id !== 'number') return;
  const control = pending.get(data.id);
  if (!control) return;
  pending.delete(data.id);
  clearTimeout(control.timer);
  if (data.ok) control.resolve(data.message);
  else control.reject(new Error(typeof data.error === 'string' ? data.error : 'Control failed'));
}

/**
 * Send a control. Null when the socket is not open: the caller then uses HTTP.
 * A control that was sent is never resent, since next/prev are not idempotent.
 */
export function sendControl(
  botId: string,
  action: PlayerControlAction,
  value?: unknown,
): Promise<unknown> | null {
  const ws = socket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return null;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('The server did not answer the control in time'));
    }, CONTROL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ type: 'control', id, botId, action, value }));
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
