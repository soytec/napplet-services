import { readFileSync, writeFileSync } from 'node:fs';

export type CaddyMode = 'dedicated' | 'shared';

export type CaddyPorts = {
  web: number;
  catalog: number;
  studio: number;
  relay: number;
  blossom: number;
  grasp: number;
};

export type CaddyConfig = {
  mode: CaddyMode;
  site: string;
  www?: string | null;
  blossom: string;
  grasp: string;
  relay?: string | null;
  ports?: Partial<CaddyPorts>;
  bindLoopback?: boolean;
  acmeEmail?: string;
  autoHttpsOff?: boolean;
};

export const DEFAULT_CADDY_PORTS: CaddyPorts = {
  web: 3000,
  catalog: 19350,
  studio: 19352,
  relay: 19347,
  blossom: 19348,
  grasp: 19349,
};

const BARE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const LOCAL_URL_ADDRESS_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::[0-9]{2,5})?$/;
const SAFE_CONFIG_PATH_RE = /^\/[a-zA-Z0-9/._-]+$/;
const SAFE_EMAIL_RE = /^[^\s{}#;'"\\@]+@[^\s{}#;'"\\@]+\.[^\s{}#;'"\\@]+$/;

function validateSiteAddress(label: string, value: string, allowSchemeOrPort: boolean): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`Missing required ${label} address.`);
  if (/[\s{}#;'"\\]/.test(trimmed)) {
    throw new Error(`Invalid characters in ${label} address: ${trimmed}`);
  }
  if (BARE_HOSTNAME_RE.test(trimmed)) return trimmed;
  if (allowSchemeOrPort && LOCAL_URL_ADDRESS_RE.test(trimmed)) return trimmed;
  throw new Error(
    `Invalid ${label} address "${trimmed}". Expected a lowercase DNS hostname${allowSchemeOrPort ? ' or http(s)://host[:port] address' : ''}.`,
  );
}

function validatePort(label: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1024 || value > 65535) {
    throw new Error(`Invalid ${label} port "${value}". Expected an integer in 1024..65535.`);
  }
  return value;
}

function resolvePorts(input?: Partial<CaddyPorts>): CaddyPorts {
  const ports: CaddyPorts = {
    web: validatePort('web', input?.web ?? DEFAULT_CADDY_PORTS.web),
    catalog: validatePort('catalog', input?.catalog ?? DEFAULT_CADDY_PORTS.catalog),
    studio: validatePort('studio', input?.studio ?? DEFAULT_CADDY_PORTS.studio),
    relay: validatePort('relay', input?.relay ?? DEFAULT_CADDY_PORTS.relay),
    blossom: validatePort('blossom', input?.blossom ?? DEFAULT_CADDY_PORTS.blossom),
    grasp: validatePort('grasp', input?.grasp ?? DEFAULT_CADDY_PORTS.grasp),
  };
  const seen = new Map<number, string>();
  for (const [name, port] of Object.entries(ports)) {
    const existing = seen.get(port);
    if (existing) {
      throw new Error(`Port collision: ${existing} and ${name} cannot both use ${port}.`);
    }
    seen.set(port, name);
  }
  return ports;
}

function defaultWwwAddress(site: string): string | null {
  if (!BARE_HOSTNAME_RE.test(site)) return null;
  if (site.startsWith('www.')) return null;
  return `www.${site}`;
}

function canonicalRedirectTarget(site: string): string {
  if (site.startsWith('http://') || site.startsWith('https://')) {
    return `${site}{uri}`;
  }
  return `https://${site}{uri}`;
}

function loopbackLine(bindLoopback: boolean): string[] {
  return bindLoopback ? ['\tbind 127.0.0.1 ::1'] : [];
}

/**
 * Deterministically render the split-architecture Caddyfile for dedicated or shared mode.
 *
 * Route precedence on the main site origin:
 * 1. `@internal` (`/internal`, `/internal/*`) -> `404` (fail-closed)
 * 2. `@studio` (`/api/studio`, `/api/studio/*`) -> Hosted Studio (`flush_interval -1`)
 * 3. `@catalog` (`/api/*`, `/cli/download/*`, `/.well-known/napplet.json`, `/sitemap.xml`, `/robots.txt`) -> Catalog API
 * 4. `@relay` (`/relay`, `/relay/*`) -> Relay
 * 5. Fallback -> stateless `napplet-soy` web shell
 */
export function renderCaddyfile(config: CaddyConfig): string {
  if (config.mode !== 'dedicated' && config.mode !== 'shared') {
    throw new Error(`Invalid Caddy mode "${String(config.mode)}". Expected "dedicated" or "shared".`);
  }
  const bindLoopback = Boolean(config.bindLoopback);
  const ports = resolvePorts(config.ports);

  const site = validateSiteAddress('site', config.site, bindLoopback);
  const www =
    config.www === null || config.www === ''
      ? null
      : config.www !== undefined
        ? validateSiteAddress('www', config.www, bindLoopback)
        : defaultWwwAddress(site);
  const blossom = validateSiteAddress('blossom', config.blossom, bindLoopback);
  const grasp = validateSiteAddress('grasp', config.grasp, bindLoopback);
  const relay =
    config.relay === null || config.relay === undefined || config.relay === ''
      ? null
      : validateSiteAddress('relay', config.relay, bindLoopback);

  const addresses = new Map<string, string>();
  for (const [label, addr] of [
    ['site', site],
    ['www', www],
    ['blossom', blossom],
    ['grasp', grasp],
    ['relay', relay],
  ] as const) {
    if (!addr) continue;
    const prev = addresses.get(addr);
    if (prev) {
      throw new Error(`Duplicate Caddy site address "${addr}" used by both ${prev} and ${label}.`);
    }
    addresses.set(addr, label);
  }

  if (config.acmeEmail && !SAFE_EMAIL_RE.test(config.acmeEmail.trim())) {
    throw new Error(`Invalid ACME email address "${config.acmeEmail}".`);
  }

  const blocks: string[] = [];

  if (config.mode === 'dedicated') {
    const globalLines = ['{', '\tadmin off'];
    if (config.autoHttpsOff) globalLines.push('\tauto_https off');
    if (config.acmeEmail) globalLines.push(`\temail ${config.acmeEmail.trim()}`);
    globalLines.push('}');
    blocks.push(globalLines.join('\n'));
  }

  const enableHsts = !site.startsWith('http://') && !config.autoHttpsOff && !bindLoopback;

  // Main site origin
  blocks.push(
    [
      `${site} {`,
      ...loopbackLine(bindLoopback),
      '\t@compressible {',
      '\t\tnot path /api/studio/events',
      '\t\tnot header Accept *text/event-stream*',
      '\t}',
      '\tencode @compressible zstd gzip',
      '\theader {',
      ...(enableHsts
        ? ['\t\tStrict-Transport-Security "max-age=31536000; includeSubDomains"']
        : []),
      '\t\tX-Content-Type-Options nosniff',
      '\t\tReferrer-Policy strict-origin-when-cross-origin',
      '\t\t-Server',
      '\t}',
      '\t@internal path /internal /internal/*',
      '\thandle @internal {',
      '\t\trespond 404',
      '\t}',
      '\t@studio path /api/studio /api/studio/*',
      '\thandle @studio {',
      `\t\treverse_proxy 127.0.0.1:${ports.studio} {`,
      '\t\t\tflush_interval -1',
      '\t\t}',
      '\t}',
      '\t@catalog path /api/* /cli/download/* /.well-known/napplet.json /sitemap.xml /robots.txt',
      '\thandle @catalog {',
      `\t\treverse_proxy 127.0.0.1:${ports.catalog}`,
      '\t}',
      '\t@relay path /relay /relay/*',
      '\thandle @relay {',
      `\t\treverse_proxy 127.0.0.1:${ports.relay}`,
      '\t}',
      '\thandle {',
      `\t\treverse_proxy 127.0.0.1:${ports.web}`,
      '\t}',
      '}',
    ].join('\n'),
  );

  // Optional www redirect
  if (www) {
    blocks.push(
      [
        `${www} {`,
        ...loopbackLine(bindLoopback),
        ...(enableHsts && !www.startsWith('http://')
          ? ['\theader Strict-Transport-Security "max-age=31536000; includeSubDomains"']
          : []),
        `\tredir ${canonicalRedirectTarget(site)} permanent`,
        '}',
      ].join('\n'),
    );
  }

  // Optional dedicated relay origin
  if (relay) {
    blocks.push(
      [
        `${relay} {`,
        ...loopbackLine(bindLoopback),
        '\theader -Server',
        `\treverse_proxy 127.0.0.1:${ports.relay}`,
        '}',
      ].join('\n'),
    );
  }

  // Blossom origin
  blocks.push(
    [
      `${blossom} {`,
      ...loopbackLine(bindLoopback),
      '\theader -Server',
      `\treverse_proxy 127.0.0.1:${ports.blossom}`,
      '}',
    ].join('\n'),
  );

  // GRASP origin (Git smart-HTTP CORS including Git-Protocol + /metrics fail-closed 404)
  blocks.push(
    [
      `${grasp} {`,
      ...loopbackLine(bindLoopback),
      '\theader -Server',
      '\trequest_body {',
      '\t\tmax_size 52428800',
      '\t}',
      '\t@private path /metrics /metrics/*',
      '\thandle @private {',
      '\t\trespond 404',
      '\t}',
      '\t@git_cors_preflight {',
      '\t\tmethod OPTIONS',
      '\t\tpath *.git/info/refs *.git/git-upload-pack *.git/git-receive-pack',
      '\t}',
      '\thandle @git_cors_preflight {',
      '\t\theader {',
      '\t\t\tAccess-Control-Allow-Origin *',
      '\t\t\tAccess-Control-Allow-Methods "GET, POST, OPTIONS"',
      '\t\t\tAccess-Control-Allow-Headers "Content-Type, Authorization, Git-Protocol"',
      '\t\t\tAccess-Control-Expose-Headers "Content-Type"',
      '\t\t\tAccess-Control-Max-Age 86400',
      '\t\t}',
      '\t\trespond 204',
      '\t}',
      '\t@git_smart_http {',
      '\t\tpath *.git/info/refs *.git/git-upload-pack *.git/git-receive-pack',
      '\t}',
      '\thandle @git_smart_http {',
      '\t\theader {',
      '\t\t\tdefer',
      '\t\t\tAccess-Control-Allow-Origin *',
      '\t\t\tAccess-Control-Allow-Methods "GET, POST, OPTIONS"',
      '\t\t\tAccess-Control-Allow-Headers "Content-Type, Authorization, Git-Protocol"',
      '\t\t\tAccess-Control-Expose-Headers "Content-Type"',
      '\t\t}',
      `\t\treverse_proxy 127.0.0.1:${ports.grasp}`,
      '\t}',
      '\thandle {',
      `\t\treverse_proxy 127.0.0.1:${ports.grasp}`,
      '\t}',
      '}',
    ].join('\n'),
  );

  return `${blocks.join('\n\n')}\n`;
}

/**
 * Detect whether an existing Napplet Caddyfile fragment already serves a dedicated relay vhost
 * (such as `relay.<site>`) so upgrades never silently drop `wss://relay.<site>`.
 */
export function detectExistingRelayDomain(
  caddyfile: string,
  options: {
    site: string;
    blossom?: string;
    grasp?: string;
    relayPort?: number;
  },
): string | null {
  const site = options.site.trim();
  const known = new Set<string>([
    site,
    site.startsWith('www.') ? site : `www.${site}`,
    options.blossom?.trim() || `blossom.${site}`,
    options.grasp?.trim() || `git.${site}`,
  ]);
  const relayPort = options.relayPort ?? DEFAULT_CADDY_PORTS.relay;
  const expectedRelayHost = `relay.${site}`;

  const lines = caddyfile.split('\n');
  let depth = 0;
  let currentHost: string | null = null;
  let currentBody: string[] = [];
  const blocks: Array<{ host: string; body: string }> = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (depth === 0) {
      const m = /^([a-z0-9.-]+)\s*\{$/.exec(line);
      if (m) {
        currentHost = m[1];
        currentBody = [];
        depth = 1;
        continue;
      }
      if (line.includes('{')) {
        depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      }
      continue;
    }
    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;
    depth += opens - closes;
    if (depth <= 0) {
      if (currentHost) {
        blocks.push({ host: currentHost, body: currentBody.join('\n') });
      }
      currentHost = null;
      currentBody = [];
      depth = 0;
    } else if (currentHost) {
      currentBody.push(line);
    }
  }

  const relayCandidates: string[] = [];
  for (const block of blocks) {
    if (known.has(block.host)) continue;
    if (!BARE_HOSTNAME_RE.test(block.host)) continue;
    const proxiesToRelay = new RegExp(`reverse_proxy\\s+127\\.0\\.0\\.1:${relayPort}\\b`).test(
      block.body,
    );
    if (block.host === expectedRelayHost || proxiesToRelay) {
      relayCandidates.push(block.host);
    }
  }

  if (relayCandidates.length === 0) return null;
  if (relayCandidates.length > 1) {
    throw new Error(
      `Multiple dedicated relay domains found in existing Caddyfile (${relayCandidates.join(', ')}). Pass --relay-domain explicitly.`,
    );
  }
  return relayCandidates[0];
}

/**
 * Safely insert or swap the managed `import <fragment>` directive inside a shared host Caddyfile
 * without modifying any other site blocks.
 */
export function mergeSharedHostCaddyfile(
  original: string,
  fragmentPath: string,
  candidatePath: string,
): string {
  if (!SAFE_CONFIG_PATH_RE.test(fragmentPath) || !SAFE_CONFIG_PATH_RE.test(candidatePath)) {
    throw new Error('Shared Caddy fragment and candidate paths must be safe absolute paths.');
  }
  const directive = `import ${fragmentPath}`;
  const lines = original.split('\n');
  const matches = lines.filter((line) => line.trim() === directive);
  if (matches.length > 1) {
    throw new Error('Duplicate Napplet Caddy imports found; inspect host Caddyfile.');
  }
  if (matches.length === 1) {
    return lines
      .map((line) => (line.trim() === directive ? `import ${candidatePath}` : line))
      .join('\n');
  }
  const normalized = original.endsWith('\n') ? original : `${original}\n`;
  return `${normalized}\n# Napplet managed site fragment\nimport ${candidatePath}\n`;
}

function parseIntArg(flag: string, value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) {
    throw new Error(`${flag} requires an integer port value.`);
  }
  return Number(value);
}

function parseCliArgs(argv: string[]) {
  let mode: CaddyMode = 'dedicated';
  let site = '';
  let www: string | null | undefined;
  let blossom = '';
  let grasp = '';
  let relay: string | null | undefined;
  let output: string | undefined;
  let bindLoopback = false;
  let autoHttpsOff = false;
  let acmeEmail: string | undefined;
  let mergeHost: string | undefined;
  let fragmentPath: string | undefined;
  let candidatePath: string | undefined;
  let hostOutput: string | undefined;
  let detectRelayPath: string | undefined;
  const ports: Partial<CaddyPorts> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--mode': {
        const value = next();
        if (value !== 'dedicated' && value !== 'shared') {
          throw new Error(`Invalid --mode "${value}". Expected "dedicated" or "shared".`);
        }
        mode = value;
        break;
      }
      case '--site':
      case '--domain':
        site = next();
        break;
      case '--www':
      case '--www-domain':
        www = next();
        break;
      case '--no-www':
        www = null;
        break;
      case '--blossom':
      case '--blossom-domain':
        blossom = next();
        break;
      case '--grasp':
      case '--grasp-domain':
      case '--git-domain':
        grasp = next();
        break;
      case '--relay':
      case '--relay-domain':
        relay = next();
        break;
      case '--web-port':
        ports.web = parseIntArg(arg, next());
        break;
      case '--catalog-port':
        ports.catalog = parseIntArg(arg, next());
        break;
      case '--studio-port':
        ports.studio = parseIntArg(arg, next());
        break;
      case '--relay-port':
        ports.relay = parseIntArg(arg, next());
        break;
      case '--blossom-port':
        ports.blossom = parseIntArg(arg, next());
        break;
      case '--grasp-port':
        ports.grasp = parseIntArg(arg, next());
        break;
      case '--bind-loopback':
        bindLoopback = true;
        break;
      case '--auto-https-off':
        autoHttpsOff = true;
        break;
      case '--acme-email':
        acmeEmail = next();
        break;
      case '--output':
      case '-o':
        output = next();
        break;
      case '--merge-host':
        mergeHost = next();
        break;
      case '--fragment':
        fragmentPath = next();
        break;
      case '--candidate':
        candidatePath = next();
        break;
      case '--host-output':
        hostOutput = next();
        break;
      case '--detect-relay-domain':
        detectRelayPath = next();
        break;
      case '--help':
      case '-h':
        console.log(
          [
            'Usage: bun scripts/deploy-caddy.ts --site <domain> [options]',
            '       bun scripts/deploy-caddy.ts --merge-host <host> --fragment <path> --candidate <path> --host-output <out>',
            '',
            'Options:',
            '  --mode dedicated|shared    Caddy deployment mode (default: dedicated)',
            '  --site <domain>            Primary site domain (e.g. napplet.soy)',
            '  --www <domain> | --no-www  Optional www redirect domain (default: www.<site>)',
            '  --blossom <domain>         Blossom domain (default: blossom.<site>)',
            '  --grasp <domain>           GRASP Git+Nostr domain (default: git.<site>)',
            '  --relay <domain>           Optional dedicated relay domain',
            '  --web-port <port>          Stateless web port (default: 3000)',
            '  --catalog-port <port>      Catalog API port (default: 19350)',
            '  --studio-port <port>       Hosted Studio port (default: 19352)',
            '  --relay-port <port>        Relay port (default: 19347)',
            '  --blossom-port <port>      Blossom port (default: 19348)',
            '  --grasp-port <port>        GRASP port (default: 19349)',
            '  --bind-loopback            Emit "bind 127.0.0.1 ::1" (local rehearsal ONLY)',
            '  --auto-https-off           Disable auto HTTPS in dedicated mode (local rehearsal)',
            '  --acme-email <email>       Optional ACME email in dedicated mode',
            '  --output <path>            Write rendered Caddyfile to file (default: stdout)',
          ].join('\n'),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    mode,
    site,
    www,
    blossom,
    grasp,
    relay,
    ports,
    bindLoopback,
    autoHttpsOff,
    acmeEmail,
    output,
    mergeHost,
    fragmentPath,
    candidatePath,
    hostOutput,
    detectRelayPath,
  };
}

if (import.meta.main) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.detectRelayPath) {
      if (!parsed.site) {
        throw new Error('--detect-relay-domain requires --site <domain>.');
      }
      const detected = detectExistingRelayDomain(readFileSync(parsed.detectRelayPath, 'utf8'), {
        site: parsed.site,
        blossom: parsed.blossom || undefined,
        grasp: parsed.grasp || undefined,
        relayPort: parsed.ports.relay,
      });
      if (detected) {
        process.stdout.write(`${detected}\n`);
      }
      process.exit(0);
    }
    if (parsed.mergeHost) {
      if (!parsed.fragmentPath || !parsed.candidatePath || !parsed.hostOutput) {
        throw new Error(
          '--merge-host requires --fragment <path>, --candidate <path>, and --host-output <out>.',
        );
      }
      if (!SAFE_CONFIG_PATH_RE.test(parsed.mergeHost) || !SAFE_CONFIG_PATH_RE.test(parsed.hostOutput)) {
        throw new Error('--merge-host and --host-output must be safe absolute paths.');
      }
      const merged = mergeSharedHostCaddyfile(
        readFileSync(parsed.mergeHost, 'utf8'),
        parsed.fragmentPath,
        parsed.candidatePath,
      );
      writeFileSync(parsed.hostOutput, merged, { mode: 0o644 });
      process.exit(0);
    }

    if (!parsed.site) {
      throw new Error('--site <domain> is required.');
    }
    const blossom =
      parsed.blossom || (BARE_HOSTNAME_RE.test(parsed.site) ? `blossom.${parsed.site}` : '');
    const grasp =
      parsed.grasp || (BARE_HOSTNAME_RE.test(parsed.site) ? `git.${parsed.site}` : '');
    if (!blossom) throw new Error('--blossom <address> is required when --site is not a bare domain.');
    if (!grasp) throw new Error('--grasp <address> is required when --site is not a bare domain.');

    const rendered = renderCaddyfile({
      mode: parsed.mode,
      site: parsed.site,
      www: parsed.www,
      blossom,
      grasp,
      relay: parsed.relay,
      ports: parsed.ports,
      bindLoopback: parsed.bindLoopback,
      autoHttpsOff: parsed.autoHttpsOff,
      acmeEmail: parsed.acmeEmail,
    });
    if (parsed.output) {
      writeFileSync(parsed.output, rendered, { mode: 0o644 });
    } else {
      process.stdout.write(rendered);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
