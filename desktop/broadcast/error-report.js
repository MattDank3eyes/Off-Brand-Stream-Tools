'use strict';
// Batches desktop errors and strips secrets before they leave the machine.
const { redact } = require('./redact');

function redactReport(text, secrets) {
  return redact(text, secrets).slice(0, 4000);
}

function createErrorReporter({ send, now = () => Date.now(), maxPerMinute = 30, batchMs = 5000 } = {}) {
  const queue = [];
  let sentAt = [];
  let timer = null;
  function push(event) {
    const row = {
      source: String(event && event.source || 'app').slice(0, 40),
      message: redactReport(event && event.message).slice(0, 500),
      stack: redactReport(event && event.stack).slice(0, 1500),
      at: now(),
    };
    queue.push(row);
    if (queue.length > 50) queue.shift();
    if (!timer) timer = setTimeout(flush, batchMs);
    return row;
  }
  function flush() {
    if (timer) clearTimeout(timer);
    timer = null;
    const cutoff = now() - 60000;
    sentAt = sentAt.filter((t) => t >= cutoff);
    const room = Math.max(0, maxPerMinute - sentAt.length);
    const batch = queue.splice(0, room);
    if (!batch.length) return { sent: 0, held: queue.length };
    const stamp = now();
    for (let i = 0; i < batch.length; i++) sentAt.push(stamp);
    if (typeof send === 'function') send(batch);
    return { sent: batch.length, held: queue.length, batch };
  }
  return { push, flush };
}

module.exports = { createErrorReporter, redactReport };
