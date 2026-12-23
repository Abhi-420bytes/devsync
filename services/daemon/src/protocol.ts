import { DevSyncError, type ErrorCode } from '@devsync/core';

/** JSON-RPC 2.0, one message per line, over the daemon's Unix socket. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

export interface RpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface RpcErrorBody {
  code: number;
  message: string;
  data?: { code: ErrorCode };
}

export type RpcResponse = { jsonrpc: '2.0'; id: number | string | null } & ({ result: unknown } | { error: RpcErrorBody });

const CODE: Record<ErrorCode, number> = {
  invalid_input: -32602,
  unauthenticated: -32001,
  forbidden: -32003,
  not_found: -32004,
  conflict: -32009,
  rate_limited: -32029,
  limit_reached: -32002,
  unavailable: -32010,
  internal: -32603,
};

export const PARSE_ERROR: RpcErrorBody = { code: -32700, message: 'Parse error' };
export const INVALID_REQUEST: RpcErrorBody = { code: -32600, message: 'Invalid request' };
export const METHOD_NOT_FOUND: RpcErrorBody = { code: -32601, message: 'Method not found' };

/** Convert any thrown value into a safe error body. Unknown errors never leak their message. */
export function toRpcError(err: unknown): RpcErrorBody {
  if (err instanceof DevSyncError) return { code: CODE[err.code], message: err.message, data: { code: err.code } };
  return { code: CODE.internal, message: 'Internal error', data: { code: 'internal' } };
}

export function fromRpcError(e: RpcErrorBody): DevSyncError {
  const code = e.data?.code ?? (e.code === METHOD_NOT_FOUND.code ? 'not_found' : e.code === -32602 ? 'invalid_input' : 'internal');
  return new DevSyncError(code, e.message);
}
