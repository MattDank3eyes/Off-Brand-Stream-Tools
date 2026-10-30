'use strict';
// Minimal obs-websocket v5 client for the browser (OBS 28+ built-in WebSocket server). No dependencies.
// Hello(0) -> Identify(1, auth = b64(sha256(b64(sha256(password + salt)) + challenge))) -> Identified(2); Request(6)/Response(7); Event(5).
(function (root) {
  const SUBS = 1 | 4 | 8 | 64;   // General, Scenes, Inputs, Outputs
  async function sha64(s) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return btoa(String.fromCharCode(...new Uint8Array(d))); }
  async function authString(password, salt, challenge) { return sha64((await sha64(password + salt)) + challenge); }
  function ObsWs() { this.ws = null; this.pending = new Map(); this.handlers = {}; this.seq = 0; }
  ObsWs.prototype.on = function (ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); return this; };
  ObsWs.prototype.emit = function (ev, d) { for (const f of this.handlers[ev] || []) { try { f(d); } catch (e) { setTimeout(() => { throw e; }); } } };
  ObsWs.prototype.connect = function (url, password) {
    this.disconnect();
    return new Promise((resolve, reject) => {
      let ws; try { ws = new WebSocket(url, 'obswebsocket.json'); } catch (e) { reject(e); return; }
      this.ws = ws; let done = false, ready = false;
      const fail = (e) => { if (!done) { done = true; reject(e); } };
      ws.onerror = () => fail(new Error('unreachable'));
      ws.onclose = (e) => { const mine = this.ws === ws; for (const p of this.pending.values()) p.reject(new Error('closed')); this.pending.clear(); if (this.ws === ws) this.ws = null; fail(new Error(e.code === 4009 ? 'auth' : 'closed')); if (ready && mine) this.emit('close', e); };
      ws.onmessage = async (m) => {
        let d; try { d = JSON.parse(m.data); } catch { return; }
        if (d.op === 0) {
          const id = { op: 1, d: { rpcVersion: 1, eventSubscriptions: SUBS } };
          if (d.d.authentication) { if (!password) { fail(new Error('auth')); ws.close(); return; } id.d.authentication = await authString(password, d.d.authentication.salt, d.d.authentication.challenge); }
          ws.send(JSON.stringify(id));
        } else if (d.op === 2) { done = true; ready = true; resolve(); this.emit('open'); }
        else if (d.op === 5) this.emit(d.d.eventType, d.d.eventData || {});
        else if (d.op === 7) {
          const p = this.pending.get(d.d.requestId); if (!p) return; this.pending.delete(d.d.requestId);
          if (d.d.requestStatus && d.d.requestStatus.result) p.resolve(d.d.responseData || {}); else p.reject(new Error((d.d.requestStatus && d.d.requestStatus.comment) || 'request failed'));
        }
      };
    });
  };
  ObsWs.prototype.call = function (requestType, requestData) {
    const ws = this.ws; if (!ws || ws.readyState !== 1) return Promise.reject(new Error('not connected'));
    const requestId = 'r' + (++this.seq);
    return new Promise((resolve, reject) => { this.pending.set(requestId, { resolve, reject }); ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData: requestData || {} } })); });
  };
  ObsWs.prototype.disconnect = function () { if (this.ws) { const w = this.ws; this.ws = null; try { w.close(); } catch { /* ignore */ } } };
  root.ObsWs = ObsWs; root.ObsWs.authString = authString;
})(typeof window !== 'undefined' ? window : globalThis);
