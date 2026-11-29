// Local storage under $ZAP_HOME (default ~/.zap). Plain JSON files, nothing leaves
// the machine except encrypted envelopes.
//
//   config.json     name, port, host, advertised address, default workdir
//   identity.json   key pairs (mode 0600)
//   contacts.json   { alias: { name, addr, signPub, boxPub, fp, inbound, reply, workdir } }
//   requests.json   contact requests received via /hello, waiting for `zap accept`
//   seen.json       recent envelope ids (replay protection)
//   threads/<id>.jsonl  every event of a conversation, both directions
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const HOME = process.env.ZAP_HOME || path.join(os.homedir(), '.zap');
const p = (...parts) => path.join(HOME, ...parts);

export const INBOUND = ['pending', 'auto'];
export const REPLY = ['approve', 'auto'];

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p(file), 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data, mode = 0o600) {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const tmp = p(`${file}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmp, p(file));
}

export const initialized = () => fs.existsSync(p('identity.json'));
export const getConfig = () => readJson('config.json', null);
export const setConfig = (c) => writeJson('config.json', c);
export const getIdentity = () => readJson('identity.json', null);
export const setIdentity = (id) => writeJson('identity.json', id);
export const getContacts = () => readJson('contacts.json', {});
export const setContacts = (c) => writeJson('contacts.json', c);
export const getRequests = () => readJson('requests.json', {});
export const setRequests = (r) => writeJson('requests.json', r);
export const logFile = () => p('zap.log');
export const pidFile = () => p('zap.pid');

export function contactByFp(fp) {
  const contacts = getContacts();
  const alias = Object.keys(contacts).find((a) => contacts[a].fp === fp);
  return alias ? { alias, ...contacts[alias] } : null;
}

// Resolve "pedro", "Pedro", "ped" -> a single contact, or throw with the options.
export function resolveContact(query) {
  const contacts = getContacts();
  const q = String(query || '').toLowerCase();
  if (contacts[q]) return { alias: q, ...contacts[q] };
  const hits = Object.keys(contacts).filter(
    (a) => a.includes(q) || String(contacts[a].name).toLowerCase().includes(q),
  );
  if (hits.length === 1) return { alias: hits[0], ...contacts[hits[0]] };
  const known = Object.keys(contacts).join(', ') || '(none)';
  throw new Error(hits.length ? `ambiguous contact "${query}": ${hits.join(', ')}` : `unknown contact "${query}". Contacts: ${known}`);
}

export function markSeen(id) {
  const seen = readJson('seen.json', []);
  if (seen.includes(id)) return false;
  seen.push(id);
  writeJson('seen.json', seen.slice(-5000));
  return true;
}

// ---- threads ---------------------------------------------------------------
// Event kinds stored in a thread:
//   dir: 'in' | 'out'      a message exchanged with the contact
//        'question'        the agent needs its owner ("vamos seguir assim ou assim?")
//        'human'           the owner's answer / note
//        'note'            system notes (agent errors, filter hits)
//   status (for in/out/question): pending | handled | draft | sent | answered | dropped

export const newThreadId = () =>
  `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;

const threadFile = (id) => {
  if (!/^[\w-]+$/.test(id)) throw new Error(`invalid thread id "${id}"`);
  return p('threads', `${id}.jsonl`);
};

export function readThread(id) {
  try {
    return fs.readFileSync(threadFile(id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function writeThread(id, events) {
  fs.mkdirSync(p('threads'), { recursive: true, mode: 0o700 });
  const tmp = `${threadFile(id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, events.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
  fs.renameSync(tmp, threadFile(id));
}

export function appendEvent(threadId, event) {
  const events = readThread(threadId);
  const e = { eid: crypto.randomBytes(4).toString('hex'), ts: new Date().toISOString(), ...event };
  events.push(e);
  writeThread(threadId, events);
  return e;
}

export function updateEvent(threadId, eid, patch) {
  const events = readThread(threadId);
  const e = events.find((x) => x.eid === eid);
  if (!e) throw new Error(`event ${eid} not found in ${threadId}`);
  Object.assign(e, patch);
  writeThread(threadId, events);
  return e;
}

export function listThreads() {
  let files = [];
  try {
    files = fs.readdirSync(p('threads')).filter((f) => f.endsWith('.jsonl'));
  } catch {}
  return files
    .map((f) => {
      const id = f.replace(/\.jsonl$/, '');
      const events = readThread(id);
      const first = events.find((e) => e.dir === 'in' || e.dir === 'out') || events[0] || {};
      const last = events[events.length - 1] || {};
      return {
        id,
        contact: first.contact,
        started_by: first.dir === 'out' ? 'me' : first.contact,
        subject: first.subject || (first.body || '').split('\n')[0].slice(0, 80),
        turns: events.filter((e) => e.dir === 'in' || (e.dir === 'out' && e.status === 'sent')).length,
        closed: events.some((e) => e.kind === 'final' && (e.dir === 'in' || e.status === 'sent')),
        pending: events.filter((e) => ['pending', 'draft'].includes(e.status)).length,
        updated: last.ts,
      };
    })
    .sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

// Everything that needs the owner's attention.
export function pendingItems() {
  const items = [];
  for (const t of listThreads()) {
    for (const e of readThread(t.id)) {
      if (e.status === 'pending' || e.status === 'draft') items.push({ thread: t.id, ...e });
    }
  }
  return items;
}
