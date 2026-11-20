const net = require('net');
const os = require('os');

/**
 * Returns non-loopback local interface IPs belonging to the server itself
 * so they are never erroneously recorded as a client's IP.
 */
function getServerOwnIps() {
  const ownIps = new Set();
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (!iface.internal && iface.address) {
        const normalized = normalizeIp(iface.address);
        if (normalized) {
          ownIps.add(normalized);
        }
      }
    }
  }
  return ownIps;
}

/**
 * Expands any valid IPv6 address into 8 lowercase 4-hex-digit groups for exact subnet/zero checks.
 */
function expandIpv6(ip) {
  if (!ip || net.isIP(ip) !== 6) return null;

  // Handle embedded IPv4 suffix (rare after normalizeIp, e.g. ::192.0.2.1)
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (net.isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const hex1 = ((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0');
    const hex2 = ((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0');
    working = `${working.slice(0, lastColon)}:${hex1}:${hex2}`;
  }

  const sides = working.split('::');
  if (sides.length > 2) return null;

  const left = sides[0] ? sides[0].split(':') : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (sides.length === 1 && missing !== 0) return null;
  if (sides.length === 2 && missing < 0) return null;

  const groups = [
    ...left,
    ...Array(missing).fill('0'),
    ...right,
  ].map((g) => g.padStart(4, '0'));

  return groups.length === 8 ? groups : null;
}

/**
 * Normalizes and validates an IP string to canonical IPv4 or IPv6 format.
 * Returns null if the input is not a valid IPv4 or IPv6 address.
 */
function normalizeIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return null;

  let ip = rawIp.trim();
  if (!ip) return null;

  // Reject explicit hostnames or placeholders
  const lower = ip.toLowerCase();
  if (lower === 'localhost' || lower === 'unknown' || lower === 'null' || lower === 'undefined') {
    return null;
  }

  // Strip surrounding quotes (e.g. RFC 7239 Forwarded for="[2001:db8::1]:443")
  if ((ip.startsWith('"') && ip.endsWith('"')) || (ip.startsWith("'") && ip.endsWith("'"))) {
    ip = ip.slice(1, -1).trim();
  }

  // Strip IPv6 brackets and optional port: [2001:db8::1]:443 -> 2001:db8::1
  if (ip.startsWith('[')) {
    const closeIdx = ip.indexOf(']');
    if (closeIdx === -1) return null;
    ip = ip.slice(1, closeIdx);
  } else if (ip.includes('.') && ip.includes(':') && !ip.toLowerCase().startsWith('::ffff:')) {
    // IPv4 with port: 203.0.113.5:54321 -> 203.0.113.5
    const parts = ip.split(':');
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      ip = parts[0];
    }
  }

  // Strip IPv4-mapped IPv6 prefix: ::ffff:203.0.113.5 -> 203.0.113.5
  if (ip.toLowerCase().startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIP(mapped) === 4) {
      ip = mapped;
    }
  }

  // Strip zone index if present on link-local IPv6 (e.g. fe80::1%eth0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  const version = net.isIP(ip);
  if (version === 4 || version === 6) {
    return ip;
  }

  return null;
}

function isLoopbackIp(ip) {
  if (!ip) return false;
  const version = net.isIP(ip);
  if (version === 4) {
    return ip.split('.').map(Number)[0] === 127;
  }
  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return false;
    return groups.slice(0, 7).every((g) => g === '0000') && groups[7] === '0001';
  }
  return false;
}

function isUnspecifiedIp(ip) {
  if (!ip) return false;
  const version = net.isIP(ip);
  if (version === 4) {
    return ip.split('.').map(Number)[0] === 0; // 0.0.0.0/8
  }
  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return false;
    return groups.every((g) => g === '0000'); // ::
  }
  return false;
}

/**
 * Checks whether a valid normalized IP is a loopback, unspecified, private, CGNAT,
 * link-local, or multicast internal address (i.e. NOT a globally routable public client IP).
 */
function isInternalOrProxyIp(ip) {
  if (!ip) return false;
  const version = net.isIP(ip);

  if (version === 4) {
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4) return false;
    const [a, b] = octets;
    if (a === 0) return true; // 0.0.0.0/8 unspecified ("this network")
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT (Render / cloud LBs)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved / broadcast
    return false;
  }

  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return false;
    const firstWord = parseInt(groups[0], 16);
    if (isUnspecifiedIp(ip)) return true; // ::
    if (isLoopbackIp(ip)) return true; // ::1
    if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local Address
    if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }

  return false;
}

const CLOUDFLARE_IPV4_CIDRS = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];

const CLOUDFLARE_IPV6_CIDRS = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

function ipv4ToUint32(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function ipv6ToBigInt(ip) {
  const groups = expandIpv6(ip);
  if (!groups) return null;
  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) + BigInt(parseInt(group, 16));
  }
  return value;
}

function isIpInCidr(ip, cidr) {
  const [network, prefixStr] = cidr.split('/');
  const prefix = Number(prefixStr);
  const version = net.isIP(ip);
  if (version === 4 && net.isIP(network) === 4) {
    const ipNum = ipv4ToUint32(ip);
    const netNum = ipv4ToUint32(network);
    if (ipNum === null || netNum === null) return false;
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    return (ipNum & mask) === (netNum & mask);
  }
  if (version === 6 && net.isIP(network) === 6) {
    const ipBig = ipv6ToBigInt(ip);
    const netBig = ipv6ToBigInt(network);
    if (ipBig === null || netBig === null) return false;
    const shift = BigInt(128 - prefix);
    return (ipBig >> shift) === (netBig >> shift);
  }
  return false;
}

function isRenderRuntime() {
  return process.env.RENDER === 'true' || Boolean(process.env.RENDER_SERVICE_ID);
}

function shouldTrustCloudflareHeaders() {
  if (process.env.TRUST_CLOUDFLARE === 'true') return true;
  if (process.env.TRUST_CLOUDFLARE === 'false') return false;
  return isRenderRuntime();
}

function isCloudflareProxyIp(ip) {
  if (!ip) return false;
  const version = net.isIP(ip);
  if (version === 4) {
    return CLOUDFLARE_IPV4_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
  }
  if (version === 6) {
    return CLOUDFLARE_IPV6_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
  }
  return false;
}

/**
 * Determines whether the peer/hop IP belongs to a trusted reverse proxy infrastructure.
 */
function isTrustedProxyPeer(peerIp) {
  if (!peerIp) return false;

  const extraTrusted = (process.env.TRUSTED_PROXY_IPS || '')
    .split(',')
    .map((s) => normalizeIp(s))
    .filter(Boolean);

  if (extraTrusted.includes(peerIp)) return true;

  if (shouldTrustCloudflareHeaders() && isCloudflareProxyIp(peerIp)) {
    return true;
  }

  // Exclude unspecified (0.0.0.0 / ::) and multicast from trusted proxies;
  // allow loopback, private RFC1918/ULA, link-local, and cloud CGNAT hops.
  if (isUnspecifiedIp(peerIp)) return false;
  return isInternalOrProxyIp(peerIp);
}

function isPublicClientIp(ip, ownServerIps) {
  if (!ip) return false;
  if (ownServerIps && ownServerIps.has(ip)) return false;
  if (isInternalOrProxyIp(ip)) return false;
  return true;
}

function parseForwardedForHeader(headerValue, sourceName, ownServerIps) {
  const rawValue = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue);
  const tokens = rawValue
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    return { ip: null, isPublic: false, isVerified: false, source: sourceName, error: 'EMPTY_FORWARDED_HEADER' };
  }

  const parsedChain = [];
  for (const token of tokens) {
    const valid = normalizeIp(token);
    if (!valid) {
      return { ip: null, isPublic: false, isVerified: false, source: sourceName, error: 'MALFORMED_FORWARDED_IP' };
    }
    parsedChain.push(valid);
  }

  // Walk right-to-left: skip trusted reverse-proxy hops & server own IPs to reach real client IP
  for (let i = parsedChain.length - 1; i >= 0; i--) {
    const candidate = parsedChain[i];
    if (isPublicClientIp(candidate, ownServerIps) && !isTrustedProxyPeer(candidate)) {
      return { ip: candidate, isPublic: true, isVerified: true, source: sourceName, error: null };
    }
  }

  // Forwarded chain contained only server/loopback/internal/unspecified IPs — never masquerade as public IP
  const onlyOwnServer = parsedChain.every((ip) => ownServerIps.has(ip));
  return {
    ip: null,
    isPublic: false,
    isVerified: false,
    source: sourceName,
    error: onlyOwnServer ? 'ONLY_SERVER_IP_IN_CHAIN' : 'NON_PUBLIC_CLIENT_IP',
  };
}

function parseSingleProxyHeader(headerValue, sourceName, ownServerIps) {
  const firstVal = Array.isArray(headerValue) ? headerValue[0] : String(headerValue);
  const parsed = normalizeIp(firstVal);
  if (!parsed) {
    return { ip: null, isPublic: false, isVerified: false, source: sourceName, error: 'MALFORMED_FORWARDED_IP' };
  }
  if (!isPublicClientIp(parsed, ownServerIps)) {
    return { ip: null, isPublic: false, isVerified: false, source: sourceName, error: 'NON_PUBLIC_CLIENT_IP' };
  }
  return { ip: parsed, isPublic: true, isVerified: true, source: sourceName, error: null };
}

function parseRfc7239Forwarded(headerValue, ownServerIps) {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue);
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const forIps = [];

  for (const entry of entries) {
    const directives = entry.split(';');
    for (const dir of directives) {
      const match = /^\s*for\s*=\s*(.+?)\s*$/i.exec(dir);
      if (match) {
        forIps.push(match[1]);
      }
    }
  }

  if (forIps.length === 0) return null;
  return parseForwardedForHeader(forIps.join(','), 'forwarded', ownServerIps);
}

/**
 * Extracts and validates the connecting user's real IPv4 or IPv6 address from an Express request.
 * Never fabricates IPs, never trusts frontend-supplied IPs, never substitutes the server's IP,
 * and rejects spoofed forwarding headers from untrusted peers.
 *
 * When deployed in production (NODE_ENV === 'production' or REQUIRE_PUBLIC_IP === 'true'),
 * non-public / loopback / unspecified addresses are strictly rejected.
 * In local non-production runs where a request arrives directly via loopback without proxy headers,
 * returns isVerified=false, isLocal=true so callers can flag rather than misrepresent it as public.
 *
 * @param {import('express').Request} req
 * @returns {{ ip: string | null, isPublic: boolean, isLocal?: boolean, isVerified: boolean, source: string | null, error: string | null }}
 */
function extractClientIp(req) {
  if (!req || !req.headers) {
    return { ip: null, isPublic: false, isVerified: false, source: null, error: 'INVALID_REQUEST' };
  }

  const ownServerIps = getServerOwnIps();
  const rawSocketIp = req.socket?.remoteAddress || req.connection?.remoteAddress || null;
  const socketIp = normalizeIp(rawSocketIp);

  // Determine whether forwarding headers from the immediate TCP peer may be trusted
  const trustProxyEnabled = Boolean(req.app?.get('trust proxy'));
  const peerIsTrustedProxy = isTrustedProxyPeer(socketIp);
  const canTrustForwardedHeaders =
    peerIsTrustedProxy &&
    (trustProxyEnabled || process.env.NODE_ENV === 'production' || isRenderRuntime() || Boolean(process.env.TRUSTED_PROXY_IPS));

  if (canTrustForwardedHeaders) {
    let firstFailure = null;
    const considerCandidate = (result) => {
      if (!result) return null;
      if (result.ip) return result;
      if (!firstFailure) firstFailure = result;
      return null;
    };

    // 1. Cloudflare headers (honored when TRUST_CLOUDFLARE=true or running on Render behind Cloudflare)
    if (shouldTrustCloudflareHeaders()) {
      const cfConnectingIp = req.headers['cf-connecting-ip'];
      if (cfConnectingIp !== undefined) {
        const hit = considerCandidate(parseSingleProxyHeader(cfConnectingIp, 'cf-connecting-ip', ownServerIps));
        if (hit) return hit;
      }

      const trueClientIp = req.headers['true-client-ip'];
      if (trueClientIp !== undefined) {
        const hit = considerCandidate(parseSingleProxyHeader(trueClientIp, 'true-client-ip', ownServerIps));
        if (hit) return hit;
      }
    }

    // 2. Vercel edge proxy header (when traffic routes through Vercel)
    const xVercelForwarded = req.headers['x-vercel-forwarded-for'];
    if (xVercelForwarded !== undefined) {
      const hit = considerCandidate(parseForwardedForHeader(xVercelForwarded, 'x-vercel-forwarded-for', ownServerIps));
      if (hit) return hit;
    }

    // 3. Standard X-Forwarded-For proxy chain (Render, Nginx, AWS ALB, CDN proxies)
    const xffHeader = req.headers['x-forwarded-for'];
    if (xffHeader !== undefined) {
      const hit = considerCandidate(parseForwardedForHeader(xffHeader, 'x-forwarded-for', ownServerIps));
      if (hit) return hit;
    }

    // 4. X-Real-IP header (Nginx / reverse proxy)
    const xRealIp = req.headers['x-real-ip'];
    if (xRealIp !== undefined) {
      const hit = considerCandidate(parseSingleProxyHeader(xRealIp, 'x-real-ip', ownServerIps));
      if (hit) return hit;
    }

    // 5. RFC 7239 Forwarded header fallback
    const forwardedHeader = req.headers['forwarded'];
    if (forwardedHeader !== undefined) {
      const parsedRfc = parseRfc7239Forwarded(forwardedHeader, ownServerIps);
      const hit = considerCandidate(parsedRfc);
      if (hit) return hit;
    }

    if (firstFailure) {
      return firstFailure;
    }
  }

  // Direct socket peer IP (or untrusted client trying to spoof XFF)
  if (!socketIp) {
    return { ip: null, isPublic: false, isVerified: false, source: null, error: 'CLIENT_IP_UNAVAILABLE' };
  }

  if (isPublicClientIp(socketIp, ownServerIps)) {
    return { ip: socketIp, isPublic: true, isVerified: true, source: 'socket', error: null };
  }

  // Strictly reject loopback/unspecified/internal IPs in production, on Render, or when public IP is required
  const strictPublicOnly =
    process.env.NODE_ENV === 'production' || process.env.REQUIRE_PUBLIC_IP === 'true' || isRenderRuntime();

  if (
    !strictPublicOnly &&
    isLoopbackIp(socketIp) &&
    !ownServerIps.has(socketIp)
  ) {
    return {
      ip: socketIp,
      isPublic: false,
      isLocal: true,
      isVerified: false,
      source: 'socket-loopback',
      error: null,
    };
  }

  return {
    ip: null,
    isPublic: false,
    isVerified: false,
    source: 'socket',
    error: ownServerIps.has(socketIp) ? 'SERVER_IP_REJECTED' : 'NON_PUBLIC_CLIENT_IP',
  };
}

module.exports = {
  extractClientIp,
  normalizeIp,
  isLoopbackIp,
  isUnspecifiedIp,
  isInternalOrProxyIp,
  isTrustedProxyPeer,
  isPublicClientIp,
  isCloudflareProxyIp,
  isRenderRuntime,
  shouldTrustCloudflareHeaders,
  getServerOwnIps,
};
