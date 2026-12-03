/**
 * Deterministic secret and credential redaction engine (OWASP ASVS / CWE-532).
 * Ensures API keys, tokens, passwords, private keys, and credentialed URIs are
 * never written to the Bridge event journal or fanned out over SSE.
 */

interface RedactionRule {
  name: string;
  regex: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const FORBIDDEN_RECORD_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty'
]);

export function isSafeRecordKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_RECORD_KEYS.has(key);
}

const PEM_BLOCK_RX = new RegExp(
  '-----BEGIN ' +
    '(?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?' +
    'PRIVATE KEY(?: BLOCK)?-----[\\s\\S]*?(?:-----END ' +
    '(?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?' +
    'PRIVATE KEY(?: BLOCK)?-----|$)',
  'g'
);

const REDACTION_RULES: RedactionRule[] = [
  {
    name: 'pem-private-key',
    regex: PEM_BLOCK_RX,
    replace: () => '[REDACTED:PRIVATE_KEY]'
  },
  {
    name: 'bridge-token',
    regex: /\bn1b_[A-Za-z0-9_-]{24,}\b/g,
    replace: () => '[REDACTED:BRIDGE_TOKEN]'
  },
  {
    name: 'aws-access-key',
    regex: new RegExp('\\b(?:AKIA|ASIA)' + '[0-9A-Z]{16}\\b', 'g'),
    replace: () => '[REDACTED:AWS_ACCESS_KEY]'
  },
  {
    name: 'github-token',
    regex: new RegExp('\\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_' + '[A-Za-z0-9_]{20,}\\b', 'g'),
    replace: () => '[REDACTED:GITHUB_TOKEN]'
  },
  {
    name: 'gitlab-token',
    regex: /\b(?:glpat|gloas|glrt)-[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED:GITLAB_TOKEN]'
  },
  {
    name: 'npm-token',
    regex: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replace: () => '[REDACTED:NPM_TOKEN]'
  },
  {
    name: 'anthropic-key',
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED:ANTHROPIC_KEY]'
  },
  {
    name: 'openai-key',
    regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED:OPENAI_KEY]'
  },
  {
    name: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: () => '[REDACTED:GOOGLE_API_KEY]'
  },
  {
    name: 'google-oauth-token',
    regex: /\bya29\.[0-9A-Za-z._-]{20,}\b/g,
    replace: () => '[REDACTED:GOOGLE_OAUTH_TOKEN]'
  },
  {
    name: 'google-client-secret',
    regex: /\bGOCSPX-[0-9A-Za-z_-]{20,}\b/g,
    replace: () => '[REDACTED:GOOGLE_CLIENT_SECRET]'
  },
  {
    name: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: () => '[REDACTED:SLACK_TOKEN]'
  },
  {
    name: 'stripe-key',
    regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g,
    replace: () => '[REDACTED:STRIPE_KEY]'
  },
  {
    name: 'bearer-or-basic-auth',
    regex: /\b(Authorization['"]?[ \t]*[:=][ \t]*['"]?(?:Bearer|Basic)[ \t]+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:AUTH_CREDENTIAL]`
  },
  {
    name: 'url-credentials',
    regex: /\b((?:postgres|postgresql|mysql|mariadb|mongodb|mongodb\+srv|redis|rediss|amqp|amqps|https?):\/\/[^/\s:@]*:)([^/\s@]+)(@)/gi,
    replace: (_m, prefix, _secret, at) => `${prefix}[REDACTED:URI_PASSWORD]${at}`
  },
  {
    name: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => '[REDACTED:JWT]'
  },
  {
    name: 'env-or-json-secret-assignment',
    regex:
      /\b([A-Za-z0-9_-]{0,40}(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API[-_]?KEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY|AUTH[-_]?KEY)[A-Za-z0-9_-]{0,40}['"]?[ \t]*[:=][ \t]*['"]?)([^\s'",;}{]{8,})/gi,
    replace: (_m, prefix, val) => {
      if (
        val.startsWith('[REDACTED:') ||
        val.startsWith('$') ||
        val === 'undefined' ||
        val === 'null' ||
        val === 'REDACTED'
      ) {
        return `${prefix}${val}`;
      }
      return `${prefix}[REDACTED:SECRET_VALUE]`;
    }
  }
];

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input;
  for (const rule of REDACTION_RULES) {
    rule.regex.lastIndex = 0;
    out = out.replace(rule.regex, rule.replace as (...args: string[]) => string);
  }
  return out;
}

export function redactObjectDeep<T>(value: T, maxDepth = 12): T {
  const seen = new WeakSet<object>();

  function walk(node: unknown, depth: number): unknown {
    if (typeof node === 'string') return redactSecrets(node);
    if (node === null || typeof node !== 'object') return node;
    if (node instanceof Date) return node.toISOString();
    if (depth >= maxDepth) return '[REDACTED:MAX_DEPTH]';
    if (seen.has(node)) return '[Circular]';
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (!isSafeRecordKey(k)) continue;
      out[k] = walk(v, depth + 1);
    }
    return out;
  }

  return walk(value, 0) as T;
}
