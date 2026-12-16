export function base64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  return Buffer.from(bytes).toString('base64url');
}

type AccessClaims = { email?: string; sub?: string; common_name?: string };

/** Sign each Access assertion with a fresh key and return its matching JWKS. */
export async function createAccessJwt(audience: string, now: number, claims: AccessClaims) {
  const payload = { aud: [audience], iss: 'https://myteam.cloudflareaccess.com', exp: now + 600, ...claims };
  const kid = 'test-kid';
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  if (jwk.kty !== 'RSA') throw new Error('Expected an RSA public key');
  const publicJwk = { ...jwk, kty: jwk.kty, kid };
  const headerPart = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payloadPart = base64Url(JSON.stringify(payload));
  const sig = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${headerPart}.${payloadPart}`)),
  );
  return { token: `${headerPart}.${payloadPart}.${base64Url(sig)}`, jwks: [publicJwk] };
}
