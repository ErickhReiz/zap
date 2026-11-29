#!/usr/bin/env node
// zap — agent-to-agent messages between developers. "só dá um /zap aí".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as store from '../src/store.js';
import { generateIdentity, fingerprint, readInvite } from '../src/crypto.js';
import { deliver, myInvite, sendHello, runAgent, transcript, normalizeAddr, DEFAULT_MAX_TURNS } from '../src/messaging.js';
import { startServer } from '../src/server.js';

const HELP = `zap — agent-to-agent messages ("só dá um /zap aí")

Setup
  zap init [--name erick] [--port 7717] [--host 0.0.0.0] [--addr 192.168.0.10:7717] [--workdir .]
  zap start | stop | status        run the inbox daemon in the background
  zap serve                        run the daemon in the foreground
  zap whoami                       name, address and security code (fingerprint)
  zap config [key=value ...]       name, addr, port, host, workdir, maxTurns

Contacts
  zap invite                       print your invite token (send it to the other dev)
  zap add <token> [--as pedro] [--inbound pending|auto] [--reply approve|auto] [--workdir path]
  zap requests                     contact requests received
  zap accept <name|fp> [--as alias] [--inbound ...] [--reply ...] [--workdir ...]
  zap reject <name|fp>
  zap contacts                     the contacts table
  zap set <alias> key=value ...    inbound, reply, workdir, addr, name
  zap remove <alias>

Messages
  zap send <alias> [text] [--file f] [--thread id] [--subject s] [--final]
                                   text from args, --file or stdin; new thread if no --thread
  zap inbox                        everything waiting for you (messages, drafts, agent questions)
  zap threads                      all conversations
  zap thread <id>                  rebuild a full conversation (zaps, réplicas, tréplicas, humans)
  zap approve <thread> [--eid x] [--file f]   send a draft (optionally replacing its text)
  zap drop <thread> [--eid x]      discard a draft
  zap answer <thread> <text> [--resume]       answer the agent / add your input to the debate
  zap resume <thread>              let the background agent take the next turn now
  zap done <thread>                mark received messages as handled

Add --json to read commands for machine output. Data lives in ${store.HOME}.`;

// ---- tiny arg parser --------------------------------------------------------
const BOOL = new Set(['json', 'final', 'resume', 'help', 'force']);
function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) opt[k] = v;
      else if (BOOL.has(k)) opt[k] = true;
      else opt[k] = argv[++i];
    } else pos.push(a);
  }
  return { pos, opt };
}

const { pos, opt } = parseArgs(process.argv.slice(2));
const cmd = pos.shift();
const out = (human, data) => console.log(opt.json ? JSON.stringify(data ?? human, null, 2) : human);
const die = (msg) => {
  console.error(`zap: ${msg}`);
  process.exit(1);
};
const need = (v, usage) => v || die(`usage: ${usage}`);

function requireInit() {
  if (!store.initialized()) die('not initialized. Run: zap init --name <your name>');
}

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return i.address;
  }
  return '127.0.0.1';
}

async function readText({ textArgs = [], file }) {
  if (file) return fs.readFileSync(file, 'utf8');
  if (textArgs.length) return textArgs.join(' ');
  if (!process.stdin.isTTY) {
    let s = '';
    for await (const c of process.stdin) s += c;
    return s;
  }
  return '';
}

function contactOptions(o) {
  const c = {};
  if (o.inbound) {
    if (!store.INBOUND.includes(o.inbound)) die(`--inbound must be ${store.INBOUND.join('|')}`);
    c.inbound = o.inbound;
  }
  if (o.reply) {
    if (!store.REPLY.includes(o.reply)) die(`--reply must be ${store.REPLY.join('|')}`);
    c.reply = o.reply;
  }
  if (o.workdir) c.workdir = path.resolve(o.workdir);
  return c;
}

function saveContact(card, alias, o) {
  const contacts = store.getContacts();
  const a = (alias || card.name).toLowerCase().replace(/[^\w-]/g, '');
  if (!a) die('invalid alias');
  const prev = contacts[a];
  if (prev && prev.fp !== card.fp) die(`alias "${a}" already used by another key. Pick another with --as`);
  contacts[a] = {
    name: card.name,
    addr: card.addr,
    signPub: card.signPub,
    boxPub: card.boxPub,
    fp: card.fp,
    inbound: 'pending',
    reply: 'approve',
    ...(prev || {}),
    ...contactOptions(o),
    added: prev?.added || new Date().toISOString(),
  };
  store.setContacts(contacts);
  return { alias: a, ...contacts[a] };
}

function findRequest(q) {
  const reqs = store.getRequests();
  const key = Object.keys(reqs).find((fp) => fp === q || reqs[fp].name.toLowerCase() === String(q).toLowerCase());
  if (!key) die(`no contact request matching "${q}". See: zap requests`);
  return { key, card: reqs[key], reqs };
}

function fmtEvent(e, me) {
  const when = (e.ts || '').replace('T', ' ').slice(0, 16);
  const tags = {
    in: () => `[${e.turn}] ${e.contact} -> ${me} (${e.kind})`,
    out: () => `[${e.turn ?? '-'}] ${me} -> ${e.contact} (${e.kind})${e.status !== 'sent' ? ` [${String(e.status).toUpperCase()}${e.reason ? `: ${e.reason}` : ''}${e.error ? `: ${e.error}` : ''}]` : ''}`,
    question: () => `[?] agent asks ${me}${e.status === 'pending' ? ' [PENDING]' : ''}`,
    human: () => `[human] ${me}`,
    note: () => `[note]`,
  };
  const tag = (tags[e.dir] || tags.note)();
  return `${tag}  ${when}  #${e.eid}\n${e.body}\n`;
}

function pidAlive() {
  try {
    const pid = Number(fs.readFileSync(store.pidFile(), 'utf8'));
    process.kill(pid, 0);
    return pid;
  } catch {
    return 0;
  }
}

async function health() {
  const cfg = store.getConfig();
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}/health`, { signal: AbortSignal.timeout(2000) });
    return (await r.json()).ok === true;
  } catch {
    return false;
  }
}

function pendingDrafts(thread, eid) {
  const drafts = store.readThread(thread).filter((e) => e.dir === 'out' && e.status === 'draft' && (!eid || e.eid === eid));
  if (!drafts.length) die(`no draft in thread ${thread}`);
  return drafts;
}

// ---- commands ---------------------------------------------------------------
const commands = {
  async init() {
    if (store.initialized() && !opt.force) die(`already initialized in ${store.HOME} (use --force to regenerate keys)`);
    const port = Number(opt.port || 7717);
    const cfg = {
      name: opt.name || os.userInfo().username,
      port,
      host: opt.host || '0.0.0.0',
      addr: opt.addr || `${lanIp()}:${port}`,
      workdir: path.resolve(opt.workdir || process.cwd()),
      maxTurns: DEFAULT_MAX_TURNS,
    };
    store.setIdentity(generateIdentity());
    store.setConfig(cfg);
    out(`zap ready as "${cfg.name}" at ${cfg.addr}\nsecurity code: ${fingerprint(store.getIdentity().signPub)}\nnext: zap start, then zap invite`, cfg);
  },

  async whoami() {
    requireInit();
    const cfg = store.getConfig();
    const fp = fingerprint(store.getIdentity().signPub);
    out(`${cfg.name} at ${cfg.addr}\nsecurity code: ${fp}\nworkdir: ${cfg.workdir}\ndaemon: ${(await health()) ? 'running' : 'stopped'}`, { ...cfg, fp });
  },

  async config() {
    requireInit();
    const cfg = store.getConfig();
    for (const kv of pos) {
      const [k, v] = kv.split(/=(.*)/s);
      if (!['name', 'addr', 'port', 'host', 'workdir', 'maxTurns'].includes(k)) die(`unknown config key "${k}"`);
      cfg[k] = ['port', 'maxTurns'].includes(k) ? Number(v) : k === 'workdir' ? path.resolve(v) : v;
    }
    if (pos.length) store.setConfig(cfg);
    out(Object.entries(cfg).map(([k, v]) => `${k}=${v}`).join('\n'), cfg);
  },

  async serve() {
    requireInit();
    startServer();
  },

  async start() {
    requireInit();
    if (pidAlive() || (await health())) return out('daemon already running');
    const self = fileURLToPath(import.meta.url);
    const logFd = fs.openSync(store.logFile(), 'a');
    const child = spawn(process.execPath, [self, 'serve'], { detached: true, stdio: ['ignore', logFd, logFd], env: process.env });
    fs.writeFileSync(store.pidFile(), String(child.pid));
    child.unref();
    for (let i = 0; i < 20 && !(await health()); i++) await new Promise((r) => setTimeout(r, 150));
    out((await health()) ? `daemon running (pid ${child.pid}), log: ${store.logFile()}` : `daemon did not answer; see ${store.logFile()}`);
  },

  async stop() {
    const pid = pidAlive();
    if (!pid) return out('daemon not running');
    process.kill(pid);
    fs.rmSync(store.pidFile(), { force: true });
    out(`stopped (pid ${pid})`);
  },

  async status() {
    requireInit();
    const up = await health();
    const n = store.pendingItems().length;
    out(`daemon: ${up ? 'running' : 'stopped'}\npending: ${n}`, { running: up, pending: n });
  },

  async invite() {
    requireInit();
    const token = myInvite();
    const cfg = store.getConfig();
    out(`${token}\n\n(name "${cfg.name}", address ${cfg.addr}, security code ${fingerprint(store.getIdentity().signPub)})`, { token });
  },

  async add() {
    requireInit();
    const card = readInvite(need(pos[0], 'zap add <token> [--as alias]'));
    if (card.fp === fingerprint(store.getIdentity().signPub)) die('that is your own invite');
    const c = saveContact(card, opt.as, opt);
    let hello = 'they were notified; they need to run: zap accept ' + store.getConfig().name;
    try {
      const r = await sendHello(c.addr);
      if (r.known) hello = 'they already have you as a contact';
    } catch (err) {
      hello = `could not reach ${c.addr} (${err.message}); send them your token: zap invite`;
    }
    out(`added ${c.alias} (${c.name}) at ${c.addr}\nsecurity code: ${c.fp}  <- confirm it with ${c.name}\ninbound=${c.inbound} reply=${c.reply}\n${hello}`, c);
  },

  async requests() {
    requireInit();
    const reqs = Object.values(store.getRequests());
    out(reqs.length ? reqs.map((r) => `${r.name}  ${r.addr}  security code ${r.fp}  (${r.received})`).join('\n') : 'no contact requests', reqs);
  },

  async accept() {
    requireInit();
    const { key, card, reqs } = findRequest(need(pos[0], 'zap accept <name|fp>'));
    const c = saveContact(card, opt.as, opt);
    delete reqs[key];
    store.setRequests(reqs);
    out(`accepted ${c.alias} (${c.name}) at ${c.addr}\nsecurity code: ${c.fp}  <- confirm it with ${c.name}\ninbound=${c.inbound} reply=${c.reply}`, c);
  },

  async reject() {
    requireInit();
    const { key, card, reqs } = findRequest(need(pos[0], 'zap reject <name|fp>'));
    delete reqs[key];
    store.setRequests(reqs);
    out(`rejected ${card.name}`);
  },

  async contacts() {
    requireInit();
    const contacts = store.getContacts();
    const rows = Object.entries(contacts).map(([alias, c]) => ({ alias, name: c.name, addr: c.addr, inbound: c.inbound, reply: c.reply, workdir: c.workdir || '', fp: c.fp }));
    if (!rows.length) return out('no contacts yet. Exchange tokens: zap invite / zap add <token>', []);
    const cols = ['alias', 'name', 'addr', 'inbound', 'reply', 'workdir', 'fp'];
    const w = cols.map((k) => Math.max(k.length, ...rows.map((r) => String(r[k]).length)));
    const line = (r) => cols.map((k, i) => String(r[k]).padEnd(w[i])).join('  ');
    out([line(Object.fromEntries(cols.map((k) => [k, k]))), ...rows.map(line)].join('\n'), rows);
  },

  async set() {
    requireInit();
    const c = store.resolveContact(need(pos.shift(), 'zap set <alias> key=value'));
    const contacts = store.getContacts();
    for (const kv of pos) {
      const [k, v] = kv.split(/=(.*)/s);
      if (k === 'inbound' || k === 'reply' || k === 'workdir') Object.assign(contacts[c.alias], contactOptions({ [k]: v }));
      else if (k === 'addr' || k === 'name') contacts[c.alias][k] = v;
      else die(`unknown key "${k}" (inbound, reply, workdir, addr, name)`);
    }
    store.setContacts(contacts);
    out(`${c.alias}: inbound=${contacts[c.alias].inbound} reply=${contacts[c.alias].reply} addr=${contacts[c.alias].addr} workdir=${contacts[c.alias].workdir || '-'}`, contacts[c.alias]);
  },

  async remove() {
    requireInit();
    const c = store.resolveContact(need(pos[0], 'zap remove <alias>'));
    const contacts = store.getContacts();
    delete contacts[c.alias];
    store.setContacts(contacts);
    out(`removed ${c.alias}`);
  },

  async send() {
    requireInit();
    const contact = store.resolveContact(need(pos.shift(), 'zap send <alias> [text] [--file f] [--thread id]'));
    const body = (await readText({ textArgs: pos, file: opt.file })).trim();
    if (!body) die('empty message');
    const thread = opt.thread || store.newThreadId();
    const existing = store.readThread(thread);
    const owner = existing.find((e) => e.contact)?.contact;
    if (owner && owner !== contact.alias) die(`thread ${thread} is with ${owner}, not ${contact.alias}`);
    const kind = opt.final ? 'final' : existing.length ? 'reply' : 'zap';
    const subject = opt.subject || (existing.length ? undefined : body.split('\n')[0].replace(/^#+\s*/, '').slice(0, 80));
    const e = await deliver({ contact, thread, kind, body, subject }).catch((err) => die(err.message));
    for (const x of existing) if (x.dir === 'in' && x.status === 'pending') store.updateEvent(thread, x.eid, { status: 'handled', handled_by: 'owner' });
    out(`zap sent to ${contact.alias} — thread ${thread}, turn ${e.turn} (${kind})`, { thread, ...e });
  },

  async inbox() {
    requireInit();
    const items = store.pendingItems();
    const reqs = Object.values(store.getRequests());
    if (!items.length && !reqs.length) return out('nothing pending', { items: [], requests: [] });
    const label = (e) =>
      e.dir === 'in' ? `message from ${e.contact} (${e.kind}, turn ${e.turn})` : e.dir === 'question' ? 'the agent asks you' : `draft to ${e.contact} waiting approval${e.reason ? ` (${e.reason})` : ''}`;
    const lines = items.map((e) => `${e.thread}  #${e.eid}  ${label(e)}\n  ${String(e.body).split('\n')[0].slice(0, 120)}`);
    for (const r of reqs) lines.push(`contact request from ${r.name} (${r.addr}, ${r.fp}) — zap accept ${r.name}`);
    out(lines.join('\n'), { items, requests: reqs });
  },

  async threads() {
    requireInit();
    const list = store.listThreads();
    out(list.length ? list.map((t) => `${t.id}  ${t.contact}  ${t.turns} turns${t.closed ? ' closed' : ''}${t.pending ? `  ${t.pending} pending` : ''}  ${t.subject || ''}`).join('\n') : 'no threads', list);
  },

  async thread() {
    requireInit();
    const id = need(pos[0], 'zap thread <id>');
    const events = store.readThread(id);
    if (!events.length) die(`no thread ${id}`);
    const me = store.getConfig().name;
    const humans = events.filter((e) => e.dir === 'human').length;
    const header = `thread ${id} with ${events.find((e) => e.contact)?.contact} — ${events.length} events, ${humans} human interventions\n${'-'.repeat(60)}`;
    out(`${header}\n${events.map((e) => fmtEvent(e, me)).join('\n')}`, events);
  },

  async approve() {
    requireInit();
    const thread = need(pos[0], 'zap approve <thread> [--eid x] [--file f]');
    for (const d of pendingDrafts(thread, opt.eid)) {
      if (opt.file) store.updateEvent(thread, d.eid, { body: fs.readFileSync(opt.file, 'utf8').trim(), edited: true });
      const draft = store.readThread(thread).find((e) => e.eid === d.eid);
      const contact = store.resolveContact(draft.contact);
      await deliver({ contact, thread, kind: draft.kind, body: draft.body, subject: draft.subject, existingEid: draft.eid }).catch((err) => die(err.message));
      store.appendEvent(thread, { dir: 'human', body: opt.file ? 'approved an edited reply' : 'approved the agent reply' });
      out(`sent draft #${draft.eid} to ${contact.alias}`);
    }
  },

  async drop() {
    requireInit();
    const thread = need(pos[0], 'zap drop <thread> [--eid x]');
    for (const d of pendingDrafts(thread, opt.eid)) store.updateEvent(thread, d.eid, { status: 'dropped' });
    out('draft dropped');
  },

  async answer() {
    requireInit();
    const thread = need(pos.shift(), 'zap answer <thread> <text> [--resume]');
    const body = (await readText({ textArgs: pos, file: opt.file })).trim();
    if (!body) die('empty answer');
    const events = store.readThread(thread);
    if (!events.length) die(`no thread ${thread}`);
    for (const q of events.filter((e) => e.dir === 'question' && e.status === 'pending')) store.updateEvent(thread, q.eid, { status: 'answered' });
    store.appendEvent(thread, { dir: 'human', body });
    out('answer recorded');
    if (opt.resume) await commands.resume(thread);
  },

  async resume(threadArg) {
    requireInit();
    const thread = threadArg || need(pos[0], 'zap resume <thread>');
    const alias = store.readThread(thread).find((e) => e.contact)?.contact;
    if (!alias) die(`no thread ${thread}`);
    await runAgent(thread, alias).catch((err) => die(err.message));
    out(transcript(store.readThread(thread).slice(-2), store.getConfig().name));
  },

  async done() {
    requireInit();
    const thread = need(pos[0], 'zap done <thread>');
    let n = 0;
    for (const e of store.readThread(thread)) if (e.dir === 'in' && e.status === 'pending') (store.updateEvent(thread, e.eid, { status: 'handled', handled_by: 'owner' }), n++);
    out(`${n} message(s) marked as handled`);
  },
};

if (!cmd || opt.help || cmd === 'help') console.log(HELP);
else if (!commands[cmd]) die(`unknown command "${cmd}". Run: zap help`);
else await commands[cmd]().catch((err) => die(err.message));
