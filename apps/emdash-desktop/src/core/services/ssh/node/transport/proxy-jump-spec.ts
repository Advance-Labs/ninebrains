const SAFE_USERNAME = /^[a-zA-Z0-9._\-@]+$/;
const SAFE_SSH_ALIAS = /^[A-Za-z0-9._@%+:/[\]-]+$/;

export type ProxyJumpHop = { user?: string; host: string; port?: number };

/** Splits and validates a ProxyJump value. Throws on anything unsafe to hand to `ssh`. */
export function parseProxyJumpSpec(jumpSpec: string): ProxyJumpHop[] {
  return splitProxyJumpSpec(jumpSpec).map((raw) => {
    const hop = parseJumpSpec(raw);
    validateJumpHost(hop, raw);
    return hop;
  });
}

export function splitProxyJumpSpec(jumpSpec: string): string[] {
  return jumpSpec
    .split(',')
    .map((jump) => jump.trim())
    .filter(Boolean);
}

function parseJumpSpec(spec: string): ProxyJumpHop {
  let rest = spec.trim();
  let user: string | undefined;
  const atIndex = rest.lastIndexOf('@');
  if (atIndex !== -1) {
    user = rest.slice(0, atIndex);
    rest = rest.slice(atIndex + 1);
  }

  if (rest.startsWith('[')) {
    const bracketEnd = rest.indexOf(']');
    if (bracketEnd !== -1) {
      const host = rest.slice(0, bracketEnd + 1);
      const suffix = rest.slice(bracketEnd + 1);
      if (suffix.startsWith(':')) {
        const port = Number.parseInt(suffix.slice(1), 10);
        return Number.isFinite(port) ? { user, host, port } : { user, host };
      }
      return { user, host };
    }
  }

  const colonIndex = rest.lastIndexOf(':');
  if (colonIndex > 0) {
    const port = Number.parseInt(rest.slice(colonIndex + 1), 10);
    if (Number.isFinite(port)) {
      return { user, host: rest.slice(0, colonIndex), port };
    }
  }

  return { user, host: rest };
}

function validateJumpHost(
  jump: { user?: string; host: string; port?: number },
  rawSpec: string
): void {
  if (!jump.host || jump.host.startsWith('-') || !SAFE_SSH_ALIAS.test(jump.host)) {
    throw new Error(`Invalid ProxyJump host: ${rawSpec}`);
  }
  if (
    jump.user !== undefined &&
    (!jump.user || jump.user.startsWith('-') || !SAFE_USERNAME.test(jump.user))
  ) {
    throw new Error(`Invalid ProxyJump user: ${rawSpec}`);
  }
  if (
    jump.port !== undefined &&
    (!Number.isInteger(jump.port) || jump.port <= 0 || jump.port > 65_535)
  ) {
    throw new Error(`Invalid ProxyJump port: ${rawSpec}`);
  }
}
