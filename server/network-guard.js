// server/network-guard.js
// SSRF & egress validation helpers for LAN ESC/POS thermal printers and external webhooks.

import net from 'node:net';
import dns from 'node:dns/promises';

const ALLOWED_PRINTER_PORTS = new Set([9100, 9101, 9102]);
const BLOCKED_SERVICE_PORTS = new Set([
  21, 22, 23, 25, 53, 80, 110, 143, 443, 445, 587, 993, 995,
  1433, 1521, 3306, 3389, 5432, 5900, 6379, 8080, 8443, 9200, 11211, 15672, 27017
]);
const ALLOWED_SHEETS_HOSTS = new Set([
  'script.google.com',
  'script.googleusercontent.com'
]);

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
  '169.254.169.254',
  '0.0.0.0'
]);

function parseIpv4Octets(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(p => Number(p));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function classifyIpv4(octets, { allowLoopback = false, requirePrivateLan = true } = {}) {
  const [a, b] = octets;
  if (a === 0) {
    return { allowed: false, reason: 'Unspecified IPv4 range (0.0.0.0/8) is blocked.' };
  }
  if (a === 127) {
    return allowLoopback
      ? { allowed: true }
      : { allowed: false, reason: 'Loopback IPv4 (127.0.0.0/8) is blocked in production.' };
  }
  if (a === 169 && b === 254) {
    return { allowed: false, reason: 'Link-local / cloud metadata IP (169.254.0.0/16) is blocked.' };
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return { allowed: false, reason: 'Carrier-grade NAT IP (100.64.0.0/10) is blocked.' };
  }
  if (a >= 224) {
    return { allowed: false, reason: 'Multicast / reserved IPv4 range is blocked.' };
  }

  const isRfc1918 = (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );

  if (requirePrivateLan && !isRfc1918) {
    return { allowed: false, reason: 'Only RFC1918 LAN IPv4 addresses are permitted for network printers.' };
  }

  return { allowed: true };
}

function extractMappedIpv4FromIpv6(ip) {
  const lower = String(ip).toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const tail = lower.slice(7);
  if (net.isIPv4(tail)) return tail;
  const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hexMatch) return null;
  const hi = parseInt(hexMatch[1], 16);
  const lo = parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function isAllowedPrinterIp(ip, options = {}) {
  const { allowLoopback = false, requirePrivateLan = true } = options;
  const raw = String(ip || '').trim().replace(/^\[|\]$/g, '');
  const zoneIdx = raw.indexOf('%');
  const cleanIp = zoneIdx !== -1 ? raw.slice(0, zoneIdx) : raw;

  const ipVersion = net.isIP(cleanIp);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(cleanIp);
    return octets ? classifyIpv4(octets, { allowLoopback, requirePrivateLan }) : { allowed: false, reason: 'Invalid IPv4.' };
  }

  if (ipVersion === 6) {
    const mappedV4 = extractMappedIpv4FromIpv6(cleanIp);
    if (mappedV4) {
      const octets = parseIpv4Octets(mappedV4);
      return octets ? classifyIpv4(octets, { allowLoopback, requirePrivateLan }) : { allowed: false, reason: 'Invalid mapped IPv4.' };
    }
    const lower = cleanIp.toLowerCase();
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') {
      return allowLoopback
        ? { allowed: true }
        : { allowed: false, reason: 'IPv6 loopback (::1) is blocked in production.' };
    }
    return { allowed: false, reason: 'Non-loopback IPv6 addresses are blocked for ESC/POS network printers.' };
  }

  return { allowed: false, reason: 'Unrecognized IP address.' };
}

function isAllowedPrinterPort(portNum, { allowEphemeralLoopback = false } = {}) {
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  if (ALLOWED_PRINTER_PORTS.has(portNum)) return true;
  if (allowEphemeralLoopback && portNum >= 1024 && !BLOCKED_SERVICE_PORTS.has(portNum)) {
    return true;
  }
  return false;
}

function resolvePrinterGuardOptions(options = {}) {
  const allowLoopback = typeof options.allowLoopback === 'boolean'
    ? options.allowLoopback
    : (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development');
  const requirePrivateLan = options.requirePrivateLan !== false;
  return { allowLoopback, requirePrivateLan };
}

function isLoopbackIpv4(ip) {
  if (!net.isIPv4(ip)) return false;
  const octets = parseIpv4Octets(ip);
  return Boolean(octets && octets[0] === 127);
}

/**
 * Validates target printer host & port syntactically before opening TCP sockets.
 */
export function validateNetworkPrinterTarget(host, port, options = {}) {
  const { allowLoopback, requirePrivateLan } = resolvePrinterGuardOptions(options);

  if (typeof host !== 'string' || !host.trim()) {
    return { valid: false, status: 400, error: 'Printer host is required.' };
  }

  const cleanHost = host.trim().replace(/^\[|\]$/g, '');
  if (cleanHost.length > 253 || /[\s/\\?#@^<>'"`!$&()*+,;=]/.test(cleanHost)) {
    return { valid: false, status: 400, error: 'Invalid printer hostname or IP characters.' };
  }

  const lowerHost = cleanHost.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(lowerHost) || lowerHost.endsWith('.internal')) {
    return { valid: false, status: 400, error: 'Blocked internal metadata or unspecified host.' };
  }

  const mappedV4 = extractMappedIpv4FromIpv6(cleanHost);
  const isLoopbackHost = (
    lowerHost === 'localhost' ||
    lowerHost.endsWith('.localhost') ||
    isLoopbackIpv4(cleanHost) ||
    lowerHost === '::1' ||
    lowerHost === '0:0:0:0:0:0:0:1' ||
    (mappedV4 !== null && isLoopbackIpv4(mappedV4))
  );

  const numericPort = Number(port);
  const allowEphemeralLoopback = allowLoopback && isLoopbackHost && process.env.NODE_ENV === 'test';
  if (!isAllowedPrinterPort(numericPort, { allowEphemeralLoopback })) {
    return {
      valid: false,
      status: 400,
      error: 'Disallowed printer port. Only ESC/POS ports 9100, 9101, and 9102 are permitted.'
    };
  }

  if (lowerHost === 'localhost' || lowerHost.endsWith('.localhost')) {
    if (!allowLoopback) {
      return { valid: false, status: 400, error: 'Loopback host is blocked in production.' };
    }
    return { valid: true, host: cleanHost, port: numericPort, isIp: false };
  }

  const ipVer = net.isIP(cleanHost);
  if (ipVer === 4 || ipVer === 6) {
    const check = isAllowedPrinterIp(cleanHost, { allowLoopback, requirePrivateLan });
    if (!check.allowed) {
      return { valid: false, status: 400, error: check.reason };
    }
    return { valid: true, host: cleanHost, port: numericPort, isIp: true, resolvedIp: cleanHost };
  }

  if (!/^[A-Za-z0-9.-]+$/.test(cleanHost)) {
    return { valid: false, status: 400, error: 'Invalid printer hostname format.' };
  }

  return { valid: true, host: cleanHost, port: numericPort, isIp: false };
}

/**
 * Resolves printer hostnames and validates every returned DNS address to prevent DNS rebinding SSRF.
 */
export async function resolveAndValidateNetworkPrinterTarget(host, port, options = {}) {
  const preCheck = validateNetworkPrinterTarget(host, port, options);
  if (!preCheck.valid) return preCheck;
  if (preCheck.isIp) return preCheck;

  const { allowLoopback, requirePrivateLan } = resolvePrinterGuardOptions(options);
  const lookupFn = typeof options.lookup === 'function' ? options.lookup : dns.lookup;

  try {
    const records = await lookupFn(preCheck.host, { all: true });
    if (!Array.isArray(records) || records.length === 0) {
      return { valid: false, status: 400, error: 'Printer hostname could not be resolved.' };
    }

    for (const rec of records) {
      const check = isAllowedPrinterIp(rec.address, { allowLoopback, requirePrivateLan });
      if (!check.allowed) {
        return {
          valid: false,
          status: 400,
          error: `Resolved printer IP blocked (${check.reason})`
        };
      }
    }

    return {
      valid: true,
      host: preCheck.host,
      port: preCheck.port,
      isIp: false,
      resolvedIp: records[0].address
    };
  } catch (err) {
    return { valid: false, status: 400, error: 'Printer hostname resolution failed.' };
  }
}

/**
 * Strict SSRF allowlist validator for Google Apps Script webhook URLs.
 */
export function validateGoogleSheetsWebhookUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, error: 'Google Sheets webhook URL is required.' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    return { valid: false, error: 'Invalid Google Sheets webhook URL format.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Disallowed Google Sheets webhook scheme: HTTPS is required.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Google Sheets webhook URL must not contain embedded credentials.' };
  }

  const host = String(parsed.hostname || '').toLowerCase();
  if (!ALLOWED_SHEETS_HOSTS.has(host)) {
    return {
      valid: false,
      error: 'Disallowed Google Sheets webhook host: must be script.google.com or script.googleusercontent.com.'
    };
  }

  return { valid: true, url: parsed.toString() };
}
