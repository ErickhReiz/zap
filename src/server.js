// The daemon: a tiny HTTP server that only accepts encrypted, signed envelopes
// from known contacts (+ unauthenticated contact requests, capped).
import http from 'node:http';
import * as store from './store.js';
import { receive, receiveHello, log } from './messaging.js';
import { fingerprint } from './crypto.js';

const LIMITS = { '/inbox': 512 * 1024, '/hello': 8 * 1024 };

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function reply(res, { status = 200, ...body }) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function startServer({ port, host } = {}) {
  const cfg = store.getConfig();
  const fp = fingerprint(store.getIdentity().signPub);
  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://x').pathname;
      if (req.method === 'GET' && path === '/health') return reply(res, { ok: true, zap: 1, fp });
      if (req.method !== 'POST' || !LIMITS[path]) return reply(res, { status: 404, error: 'not found' });
      const body = await readBody(req, LIMITS[path]);
      return reply(res, path === '/inbox' ? receive(body) : receiveHello(body));
    } catch (err) {
      log(`request error: ${err.message}`);
      return reply(res, { status: err.status || 500, error: err.status ? err.message : 'internal error' });
    }
  });
  const p = port || cfg.port;
  const h = host || cfg.host;
  server.listen(p, h, () => log(`zap listening on ${h}:${p} as "${cfg.name}" (${fp}), advertised as ${cfg.addr}`));
  return server;
}
