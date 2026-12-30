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
  sign(message: string): Promise<string>;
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
    sign: async (message) => base64(der(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, text(message))))),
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
