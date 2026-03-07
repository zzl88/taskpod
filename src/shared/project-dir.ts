/**
 * Project directory type: local path or remote (ssh://[user@]host:/path).
 * Used for TASKPOD_PROJECT_DIR and submit_task repo_root.
 */

import { resolve } from "path";

export interface LocalProjectDir {
  kind: "local";
  path: string;
}

export interface RemoteProjectDir {
  kind: "remote";
  user?: string;
  host: string;
  port?: number;
  path: string;
}

export type ProjectDir = LocalProjectDir | RemoteProjectDir;

/** Default SSH port when not specified. */
const DEFAULT_SSH_PORT = 22;

/**
 * Expand leading ~ to HOME in a path (local only).
 */
function expandTilde(path: string): string {
  const s = path.trim();
  if (s === "~") return process.env.HOME || s;
  if (s.startsWith("~/")) return resolve(process.env.HOME || "", s.slice(2));
  if (s.startsWith("~\\")) return resolve(process.env.HOME || "", s.slice(2));
  return s;
}

/**
 * Parse ssh://[user@]host/path or ssh://[user@]host:port/path.
 * Path is the URL path component (no colon before path).
 */
function parseSshUrl(value: string): RemoteProjectDir | null {
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith("ssh://")) return null;
  const rest = trimmed.slice(6);
  const slash = rest.indexOf("/");
  const authority = slash >= 0 ? rest.slice(0, slash) : rest;
  const pathPart = slash >= 0 ? rest.slice(slash) || "/" : "/";
  if (!authority) return null;

  let user: string | undefined;
  let host: string;
  let port: number | undefined;
  const at = authority.indexOf("@");
  if (at >= 0) {
    user = authority.slice(0, at);
    const hostPort = authority.slice(at + 1);
    const colon = hostPort.lastIndexOf(":");
    if (colon >= 0) {
      const portStr = hostPort.slice(colon + 1);
      const portNum = parseInt(portStr, 10);
      if (!Number.isNaN(portNum) && portNum > 0 && portNum <= 65535) {
        host = hostPort.slice(0, colon);
        port = portNum;
      } else {
        host = hostPort;
      }
    } else {
      host = hostPort;
    }
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) {
      const portStr = authority.slice(colon + 1);
      const portNum = parseInt(portStr, 10);
      if (!Number.isNaN(portNum) && portNum > 0 && portNum <= 65535) {
        host = authority.slice(0, colon);
        port = portNum;
      } else {
        host = authority;
      }
    } else {
      host = authority;
    }
  }
  const path = pathPart === "/" ? "/" : pathPart.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  return { kind: "remote", user, host, port, path };
}

/**
 * Parse SCP-style [user@]host:path (single colon; path after it).
 * Path may be absolute (/...) or relative (~/... or path).
 */
function parseScpStyle(value: string): RemoteProjectDir | null {
  const trimmed = value.trim();
  if (trimmed.startsWith("ssh://") || trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return null;
  }
  const colon = trimmed.indexOf(":");
  if (colon < 0) return null;
  const left = trimmed.slice(0, colon);
  const pathPart = trimmed.slice(colon + 1).trim();
  if (!pathPart) return null;
  const at = left.indexOf("@");
  let user: string | undefined;
  let host: string;
  if (at >= 0) {
    user = left.slice(0, at);
    host = left.slice(at + 1);
  } else {
    host = left;
  }
  if (!host) return null;
  const path = pathPart.startsWith("/") ? pathPart : pathPart.replace(/\/+/g, "/");
  return { kind: "remote", user, host, path };
}

/**
 * Parse a project dir string into LocalProjectDir or RemoteProjectDir.
 * - ssh://[user@]host/path or ssh://[user@]host:port/path → remote
 * - [user@]host:path (SCP-style) → remote
 * - Otherwise → local (expand ~, resolve to absolute).
 */
export function parseProjectDir(value: string): ProjectDir {
  const trimmed = value.trim();
  if (!trimmed) {
    return { kind: "local", path: resolve(process.cwd()) };
  }
  const sshUrl = parseSshUrl(trimmed);
  if (sshUrl) return sshUrl;
  const scp = parseScpStyle(trimmed);
  if (scp) return scp;
  const absolute = resolve(expandTilde(trimmed));
  return { kind: "local", path: absolute };
}

export function isRemoteProjectDir(parsed: ProjectDir): parsed is RemoteProjectDir {
  return parsed.kind === "remote";
}

/**
 * Format SSH target for use in ssh commands: user@host or host.
 * Port is not included; use formatSshTargetWithPort if needed.
 */
export function formatSshTarget(parsed: RemoteProjectDir): string {
  if (parsed.user) return `${parsed.user}@${parsed.host}`;
  return parsed.host;
}

/**
 * Format for ssh command including port if not default: -p port or empty.
 */
export function formatSshPortArg(parsed: RemoteProjectDir): string[] {
  if (parsed.port != null && parsed.port !== DEFAULT_SSH_PORT) {
    return ["-p", String(parsed.port)];
  }
  return [];
}

/**
 * Canonical string for registry/list_tasks matching.
 * Remote: ssh://[user@]host[:port]/path (port included only when not 22).
 * Local: absolute path (normalized).
 */
export function normalizeProjectDir(parsed: ProjectDir): string {
  if (parsed.kind === "local") {
    return parsed.path;
  }
  const portPart =
    parsed.port != null && parsed.port !== DEFAULT_SSH_PORT ? `:${parsed.port}` : "";
  const userPart = parsed.user ? `${parsed.user}@` : "";
  return `ssh://${userPart}${parsed.host}${portPart}${parsed.path}`;
}
