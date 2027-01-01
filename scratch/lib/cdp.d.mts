export interface CdpTarget {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl: string;
}

export interface CdpClient {
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  evalJs(expression: string, opts?: { timeout?: number; awaitPromise?: boolean; sessionId?: string }): Promise<any>;
  close(): void;
}

export function listTargets(port?: number): Promise<CdpTarget[]>;
export function openTab(url: string, port?: number): Promise<CdpTarget>;
export function connectCdp(wsUrl: string, timeoutMs?: number): Promise<CdpClient>;
export function ensureAnchorAndCloseTab(targetId: string, port?: number): Promise<{ closed: boolean }>;
