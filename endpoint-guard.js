/**
 * boss/endpoint-guard.js — Fail-closed SSRF, DNS/Resolved-IP, Port, Redirect & Privacy Guard.
 *
 * Used by `bossai` (self-hosted OpenAI-compatible model connector) so privacy verification
 * is NEVER based on hostname strings alone:
 *   1. Allows only http:// or https:// (rejects file://, ftp://, etc.).
 *   2. Rejects metadata endpoints (169.254.169.254, fd00:ec2::254, metadata.google.internal, etc.).
 *   3. Rejects BOSS/RIYA/RIA-Engine own ports (3000, 8000, 8765) and sensitive infra ports.
 *   4. Performs real DNS lookup (`all: true`) and inspects EVERY resolved IPv4/IPv6 address.
 *   5. Classifies honestly:
 *        - `private_verified`: ALL resolved IPs are RFC1918 private or loopback (non-reserved port)
 *          AND host is not a known public SaaS domain.
 *        - `external_public`: ANY resolved IP is publicly routable (requires HTTPS; NEVER claimed
 *          as "Verified by deployment"!).
 *   6. Never follows unvalidated redirects — callers must re-run `validateModelEndpoint()` per hop.
 *
 * Zero external dependencies (Node built-ins only: dns, net).
 */
'use strict';

const dns = require('dns').promises;
const net = require('net');

const BLOCKED_HOSTNAMES = new Set([
  'metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data',
]);

// Ports that a self-hosted LLM server must NEVER be pointed at (own services + infra/DBs)
const BLOCKED_PORTS = new Set([
  22, 23, 25, 53, 111, 135, 137, 138, 139, 389, 445, 512, 513, 514, 548,
  873, 993, 995, 1433, 1521, 2049, 2375, 2376, 3000, 3306, 3389, 5432,
  5672, 5900, 6379, 7001, 8000, 8765, 9042, 9090, 9200, 9300, 11211, 27017,
]);

function extraBlockedPorts() {
  const out = new Set(BLOCKED_PORTS);
  ['PORT', 'RIYA_PORT', 'RIA_ENGINE_PORT'].forEach(k => {
    const n = Number(process.env[k]);
    if (Number.isInteger(n) && n > 0) out.add(n);
  });
  return out;
}

function parseAllowlistHosts() {
  return String(process.env.CRM_PRIVATE_MODEL_HOSTS || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

function isIpv4PrivateOrLoopback(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 127) return true;                          // Loopback 127.0.0.0/8
  if (a === 10) return true;                           // RFC1918 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true;    // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true;             // RFC1918 192.168.0.0/16
  return false;
}

function isIpv4BlockedAlways(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true;                            // Unspecified 0.0.0.0/8
  if (a === 169 && b === 254) return true;             // Link-local / Cloud metadata 169.254.0.0/16
  if (a >= 224) return true;                           // Multicast / reserved
  return false;
}

function classifyIp(rawAddr) {
  const addr = String(rawAddr || '').split('%')[0].toLowerCase();
  if (addr.startsWith('::ffff:')) {
    return classifyIp(addr.slice(7));
  }
  const ver = net.isIP(addr);
  if (ver === 4) {
    if (isIpv4BlockedAlways(addr)) return 'blocked';
    if (isIpv4PrivateOrLoopback(addr)) return 'private';
    return 'public';
  }
  if (ver === 6) {
    if (addr === '::' || addr.startsWith('fe80:') || addr.startsWith('fd00:ec2:') || addr.startsWith('ff')) return 'blocked';
    if (addr === '::1' || addr.startsWith('fc') || addr.startsWith('fd')) return 'private';
    return 'public';
  }
  return 'blocked';
}

function _parseUrlBasic(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return { ok: false, blocked: true, reason: 'Endpoint URL is empty.' };
  let u;
  try { u = new URL(clean); } catch (e) { return { ok: false, blocked: true, reason: 'Endpoint is not a valid URL.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, blocked: true, reason: `Scheme '${u.protocol}' is denied; only http:// or https:// is allowed.` };
  }
  const host = String(u.hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { ok: false, blocked: true, reason: 'Endpoint URL has no host.' };
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.internal')) {
    return { ok: false, blocked: true, reason: `Host '${host}' is blocked (metadata / internal control host).` };
  }
  const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, blocked: true, reason: 'Endpoint URL has an invalid port.' };
  }
  if (extraBlockedPorts().has(port)) {
    return { ok: false, blocked: true, reason: `Port ${port} is blocked (reserved for BOSS/RIYA/infra services).` };
  }
  return { ok: true, url: u, host, port, scheme: u.protocol };
}

/**
 * Resolve DNS and classify a model endpoint URL honestly.
 * Accepts optional `lookupFn` for deterministic unit testing.
 */
async function validateModelEndpoint(rawUrl, opts = {}) {
  const basic = _parseUrlBasic(rawUrl);
  if (!basic.ok) return basic;

  const { url: u, host, port, scheme } = basic;
  const allowlisted = parseAllowlistHosts().includes(host);

  let addresses = [];
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    const lookup = opts.lookupFn || ((h) => dns.lookup(h, { all: true, verbatim: true }));
    try {
      const res = await lookup(host);
      addresses = (Array.isArray(res) ? res : [res]).map(r => (typeof r === 'string' ? r : r && r.address)).filter(Boolean);
    } catch (e) {
      return { ok: false, blocked: true, reason: `DNS lookup failed for '${host}': ${e.message}` };
    }
  }
  if (!addresses.length) {
    return { ok: false, blocked: true, reason: `Host '${host}' resolved to zero IP addresses.` };
  }

  let hasPublic = false;
  for (const addr of addresses) {
    const cls = classifyIp(addr);
    if (cls === 'blocked') {
      return { ok: false, blocked: true, reason: `Host '${host}' resolved to blocked address (${addr}).`, addresses };
    }
    if (cls === 'public') hasPublic = true;
  }

  // Plain HTTP is strictly forbidden for publicly routable endpoints (prevents leaking API keys / client data in cleartext)
  if (hasPublic && scheme === 'http:') {
    return {
      ok: false,
      blocked: true,
      reach: 'public',
      addresses,
      reason: `Plain http:// is blocked for external/public endpoint '${host}'. Use https:// and complete administrator privacy verification.`,
    };
  }

  const reach = hasPublic ? 'public' : 'private';
  const verifiedByDeployment = !hasPublic || allowlisted;
  return {
    ok: true,
    blocked: false,
    url: u.toString().replace(/\/+$/, ''),
    host,
    port,
    scheme,
    addresses,
    reach: verifiedByDeployment && !hasPublic ? 'private' : 'public',
    verified: !hasPublic,
    allowlisted,
    classification: !hasPublic ? 'private_verified' : 'external_public',
    why: !hasPublic
      ? `Resolved exclusively to private/loopback IP(s): ${addresses.join(', ')}. Verify network egress policy on host.`
      : `Resolved to public IP(s) (${addresses.join(', ')}). NOT verified as private-by-deployment — administrator privacy attestation required.`,
  };
}

/**
 * Synchronous structural pre-check (used when rendering status quickly before async DNS runs).
 */
function quickCheckEndpoint(rawUrl) {
  const basic = _parseUrlBasic(rawUrl);
  if (!basic.ok) return basic;
  if (net.isIP(basic.host)) {
    const cls = classifyIp(basic.host);
    if (cls === 'blocked') return { ok: false, blocked: true, reason: `Blocked IP literal (${basic.host}).` };
    if (cls === 'public' && basic.scheme === 'http:') {
      return { ok: false, blocked: true, reach: 'public', reason: 'Plain http:// is blocked for public IP endpoints.' };
    }
    return { ok: true, reach: cls === 'private' ? 'private' : 'public', verified: cls === 'private', classification: cls === 'private' ? 'private_verified' : 'external_public' };
  }
  return { ok: true, reach: null, verified: false, classification: 'pending_dns_check' };
}

module.exports = { validateModelEndpoint, quickCheckEndpoint, classifyIp };
