import { isIP } from 'node:net';

/** `10.0.0.1` as a number, or undefined when it is not a dotted IPv4 address. */
function v4(addr: string): number | undefined {
  if (isIP(addr) !== 4) return undefined;
  return addr.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

/** Whether an IPv4 CIDR block contains an address. IPv6 blocks answer `false` (callers treat them apart). */
export function cidrContains(cidr: string, addr: string): boolean {
  const [base, bitsText] = cidr.split('/');
  const bits = Number(bitsText);
  const b = base ? v4(base) : undefined;
  const a = v4(addr);
  if (b === undefined || a === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32)
    return false;
  if (bits === 0) return true;
  const shift = 2 ** (32 - bits);
  return Math.floor(b / shift) === Math.floor(a / shift);
}

/** A plain address as a one-address block (`1.2.3.4/32`, `::1/128`); a block is returned as it is. */
export function toCidr(addrOrCidr: string): string {
  if (addrOrCidr.includes('/')) return addrOrCidr;
  const kind = isIP(addrOrCidr);
  if (kind === 4) return `${addrOrCidr}/32`;
  if (kind === 6) return `${addrOrCidr}/128`;
  throw new Error(`"${addrOrCidr}" is not an IP address or a CIDR block`);
}

export const isIpv6Cidr = (cidr: string): boolean => cidr.includes(':');

/** The cloud metadata endpoints: link-local IPv4 (AWS, GCP, Azure, OCI, ...) and the AWS IPv6 address. */
export const METADATA_V4 = '169.254.169.254';
export const METADATA_V6 = 'fd00:ec2::254';
