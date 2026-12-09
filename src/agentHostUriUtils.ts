import type * as vscode from 'vscode';

export interface AgentHostUriMeta {
  readonly scheme?: string;
  readonly authority?: string;
  readonly path?: string;
  readonly contentRef?: boolean;
}

export function encodeBase64Url(str: string): string {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function decodeAgentHostUriMeta(uri: Pick<vscode.Uri, 'query'>): AgentHostUriMeta | undefined {
  if (!uri.query) {
    return undefined;
  }
  const encoded = new URLSearchParams(uri.query).get('_ah');
  if (!encoded) {
    return undefined;
  }
  try {
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as AgentHostUriMeta) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Returns true only for working-tree filesystem URIs on our Agent Host authority.
 * Excludes read-only diff/snapshot URIs such as `_ah={"scheme":"git-blob",...}` or
 * `contentRef: true` that share the same `uri.path` as the working-tree file.
 */
export function isAgentHostWorkingTreeFileUri(
  uri: Pick<vscode.Uri, 'scheme' | 'authority' | 'query'>,
  expectedAuthorityLower: string,
): boolean {
  if (uri.scheme !== 'vscode-agent-host' || uri.authority.toLowerCase() !== expectedAuthorityLower) {
    return false;
  }
  if (!uri.query) {
    return true;
  }
  const encoded = new URLSearchParams(uri.query).get('_ah');
  if (!encoded) {
    return true;
  }
  const meta = decodeAgentHostUriMeta(uri);
  return Boolean(
    meta &&
    !meta.contentRef &&
    meta.scheme === 'file' &&
    !meta.authority &&
    meta.path === undefined,
  );
}
