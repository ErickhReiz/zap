// Identity, end-to-end encryption and signatures. Node's built-in crypto only.
//
// Each install has two key pairs:
//   - Ed25519 (sign): proves who sent a message.
//   - X25519  (box):  lets anyone with the public key encrypt *to* you.
//
// A message is sealed with a fresh ephemeral X25519 key -> HKDF -> AES-256-GCM,
// and the whole envelope is signed with the sender's Ed25519 key. The receiving
// daemon drops anything not signed by a key in its contacts table.
import crypto from 'node:crypto';

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url');
const pubKey = (s) => crypto.createPublicKey({ key: unb64(s), format: 'der', type: 'spki' });
const privKey = (s) => crypto.createPrivateKey({ key: unb64(s), format: 'der', type: 'pkcs8' });
const exportPub = (k) => b64(k.export({ type: 'spki', format: 'der' }));
const exportPriv = (k) => b64(k.export({ type: 'pkcs8', format: 'der' }));

export function generateIdentity() {
  const sign = crypto.generateKeyPairSync('ed25519');
  const box = crypto.generateKeyPairSync('x25519');
  return {
    signPub: exportPub(sign.publicKey),
    signPriv: exportPriv(sign.privateKey),
    boxPub: exportPub(box.publicKey),
    boxPriv: exportPriv(box.privateKey),
  };
}

// Short, human-checkable id of a signing key (compare it out of band, like
// WhatsApp's security code).
export function fingerprint(signPub) {
  const hex = crypto.createHash('sha256').update(unb64(signPub)).digest('hex').slice(0, 20);
  return hex.match(/.{4}/g).join('-');
}

export function sign(data, signPriv) {
  return b64(crypto.sign(null, Buffer.from(data), privKey(signPriv)));
}

export function verify(data, sig, signPub) {
  try {
    return crypto.verify(null, Buffer.from(data), pubKey(signPub), unb64(sig));
  } catch {
    return false;
  }
}

function deriveKey(shared, ephPub) {
  return Buffer.from(crypto.hkdfSync('sha256', shared, unb64(ephPub), Buffer.from('zap/v1'), 32));
}

const canonical = (header) =>
  JSON.stringify([header.v, header.id, header.from, header.to, header.ts, header.eph]);

// Encrypt `payload` (any JSON value) for `recipient` ({ boxPub, signPub }) as `me`.
export function seal(payload, recipient, me) {
  const eph = crypto.generateKeyPairSync('x25519');
  const header = {
    v: 1,
    id: crypto.randomUUID(),
    from: fingerprint(me.signPub),
    to: fingerprint(recipient.signPub),
    ts: Date.now(),
    eph: exportPub(eph.publicKey),
  };
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: pubKey(recipient.boxPub) });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(shared, header.eph), iv);
  cipher.setAAD(Buffer.from(canonical(header)));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const box = { iv: b64(iv), ct: b64(ct), tag: b64(cipher.getAuthTag()) };
  const sig = sign(`${canonical(header)}.${box.iv}.${box.ct}.${box.tag}`, me.signPriv);
  return { ...header, ...box, sig };
}

// Verify and decrypt an envelope from `sender` ({ signPub }) addressed to `me`.
// Throws on anything wrong; returns the payload otherwise.
export function open(env, sender, me) {
  const header = { v: env.v, id: env.id, from: env.from, to: env.to, ts: env.ts, eph: env.eph };
  if (env.v !== 1) throw new Error('unsupported version');
  if (env.to !== fingerprint(me.signPub)) throw new Error('not addressed to me');
  if (env.from !== fingerprint(sender.signPub)) throw new Error('sender mismatch');
  const signed = `${canonical(header)}.${env.iv}.${env.ct}.${env.tag}`;
  if (!verify(signed, env.sig, sender.signPub)) throw new Error('bad signature');
  const shared = crypto.diffieHellman({ privateKey: privKey(me.boxPriv), publicKey: pubKey(env.eph) });
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(shared, env.eph), unb64(env.iv));
  decipher.setAAD(Buffer.from(canonical(header)));
  decipher.setAuthTag(unb64(env.tag));
  const pt = Buffer.concat([decipher.update(unb64(env.ct)), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

// Invite token: everything a peer needs to add you, signed so it can't be
// tampered with in transit (address swapped, key swapped).
export function makeInvite(me, name, addr) {
  const card = { name, addr, signPub: me.signPub, boxPub: me.boxPub };
  const body = b64(JSON.stringify(card));
  return `zap1.${body}.${sign(body, me.signPriv)}`;
}

export function readInvite(token) {
  const [prefix, body, sig] = String(token).trim().split('.');
  if (prefix !== 'zap1' || !body || !sig) throw new Error('invalid invite token');
  const card = JSON.parse(unb64(body).toString('utf8'));
  if (!card.signPub || !card.boxPub || !card.name) throw new Error('invalid invite token');
  if (!verify(body, sig, card.signPub)) throw new Error('invite signature does not match');
  return { ...card, fp: fingerprint(card.signPub) };
}
