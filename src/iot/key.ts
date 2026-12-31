/**
 * A key of the device: it signs its hello, so nothing secret ever leaves the device and a leak on the
 * server lets nobody pretend to be it. Uses Web Crypto (Node.js, and pages on https:// or localhost).
 */

export interface DeviceKey {
  /** The public half, as PEM. The server gets this. */
  readonly publicKey: string;
  /** SHA-256 of the public key (DER), in hex: how the server finds it. */
  readonly fingerprint: string;
  /** True when `fingerprint` is that of a certificate, not of the key. */
  readonly certificate?: boolean;
  /** An ECDSA P-256 signature with SHA-256, in DER, as base64. */
  sign(message: string | Uint8Array<ArrayBuffer>): Promise<string>;
}

const CURVE = { name: 'ECDSA', namedCurve: 'P-256' };
const text = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;
const base64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const hex = (b: ArrayBuffer): string => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const pem = (kind: string, der: ArrayBuffer): string => `-----BEGIN ${kind}-----\n${base64(new Uint8Array(der)).replace(/.{64}(?=.)/g, '$&\n')}\n-----END ${kind}-----\n`;
const unpem = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-----[^-]+-----|\s+/g, '')), (c) => c.charCodeAt(0));

export const sha256 = async (s: string): Promise<string> => hex(await crypto.subtle.digest('SHA-256', text(s)));

/** Web Crypto gives the two numbers side by side; everyone else takes them in DER. */
function der(raw: Uint8Array): Uint8Array {
  const number = (b: Uint8Array): number[] => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const n = Array.from(b.subarray(i));
    if (n[0]! >= 0x80) n.unshift(0);
    return [2, n.length, ...n];
  };
  const both = [...number(raw.subarray(0, 32)), ...number(raw.subarray(32))];
  return Uint8Array.from([0x30, both.length, ...both]);
}

/** A device key from a pair of Web Crypto, for example one kept in IndexedDB that cannot be read out. */
export async function deviceKey(pair: { privateKey: CryptoKey; publicKey: CryptoKey }): Promise<DeviceKey> {
  const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
  return {
    publicKey: pem('PUBLIC KEY', spki),
    fingerprint: hex(await crypto.subtle.digest('SHA-256', spki)),
    sign: async (message) => base64(der(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, typeof message === 'string' ? text(message) : message)))),
  };
}

/** Makes a new private key, as PEM. Keep it where only the device can read it, and make it once. */
export async function createPrivateKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey(CURVE, true, ['sign', 'verify']);
  return pem('PRIVATE KEY', await crypto.subtle.exportKey('pkcs8', pair.privateKey));
}

/** A device key from a private key as PEM (`BEGIN PRIVATE KEY`, P-256). */
export async function loadPrivateKey(privatePem: string): Promise<DeviceKey> {
  if (!privatePem.includes('BEGIN PRIVATE KEY')) throw new TypeError('the private key is PEM (BEGIN PRIVATE KEY), P-256');
  const privateKey = await crypto.subtle.importKey('pkcs8', unpem(privatePem), CURVE, true, ['sign']);
  const { d: _, key_ops: __, ...open } = await crypto.subtle.exportKey('jwk', privateKey);
  return deviceKey({ privateKey, publicKey: await crypto.subtle.importKey('jwk', open, CURVE, true, ['verify']) });
}

/** Where a device keeps its certificate (PEM; not secret). */
export interface CertificateStore {
  load(): string | null;
  save(certificate: string): void;
}

export interface CertificateFacts {
  /** SHA-256 of the certificate (DER), in hex. */
  fingerprint: string;
  /** Good from and until (epoch milliseconds). */
  from: number;
  to: number;
}

/** What a device needs to know about a certificate (PEM). */
export async function readCertificate(certificate: string): Promise<CertificateFacts> {
  const body = certificate.includes('END CERTIFICATE-') ? unpem(certificate) : new Uint8Array();
  // The two times stand side by side: YYMMDDhhmmssZ.
  const chars = String.fromCharCode(...body);
  const m = /\x17\x0d(\d{12})Z\x17\x0d(\d{12})Z/.exec(chars);
  if (!m) throw new TypeError('not a certificate (PEM)');
  const when = (t: string): number => {
    const [y, mo, d, h, mi, s] = t.match(/../g)!.map(Number) as [number, number, number, number, number, number];
    return Date.UTC(2000 + y, mo - 1, d, h, mi, s);
  };
  return { fingerprint: hex(await crypto.subtle.digest('SHA-256', body)), from: when(m[1]!), to: when(m[2]!) };
}

/** A request for a certificate (CSR, PEM) of this key. */
export async function certificateRequest(key: DeviceKey, name: string): Promise<string> {
  const node = (tag: number, ...parts: ArrayLike<number>[]): number[] => {
    const content = parts.flatMap((p) => Array.from(p));
    const n = content.length;
    return [tag, ...(n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]), ...content];
  };
  const who = node(0x30, node(0x31, node(0x30, [6, 3, 0x55, 4, 3], node(0x0c, text(name)))));
  const asked = Uint8Array.from(node(0x30, [2, 1, 0], who, unpem(key.publicKey), [0xa0, 0]));
  const signature = Uint8Array.from(atob(await key.sign(asked)), (c) => c.charCodeAt(0));
  const ecdsaSha256 = [6, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2];
  return pem('CERTIFICATE REQUEST', Uint8Array.from(node(0x30, asked, node(0x30, ecdsaSha256), node(3, [0], signature))).buffer);
}
