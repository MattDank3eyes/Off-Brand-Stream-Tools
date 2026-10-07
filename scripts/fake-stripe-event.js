#!/usr/bin/env node
'use strict';
// Build a realistic, correctly signed checkout.session.completed event and POST it to the local
// server. For testing without Stripe. Uses a FAKE secret unless you pass your own (e.g. the whsec_
// printed by `stripe listen`). Never put a real live secret on the command line.
//
// Usage: node scripts/fake-stripe-event.js --url <your webhook URL from Settings> --secret <the whsec_ you saved> [options]
//   --url http://127.0.0.1:3000/webhook/stripe/<webhook token>   (required: each user has their own URL)
//   --secret whsec_...   (default: $STRIPE_WEBHOOK_SECRET)
//   --amount 12.50 (major units)  --currency usd  --name "Alice"  --message "hi"  --no-name
//   --status paid|unpaid  --type checkout.session.completed  --id evt_...  (reuse id to test dedupe)
//   --bad-sig  (sign with the wrong secret)   --old (timestamp 10 min old)
const crypto = require('crypto');
const a = process.argv.slice(2);
const opt = (k, d) => { const i = a.indexOf('--' + k); return i >= 0 && a[i + 1] !== undefined && !a[i + 1].startsWith('--') ? a[i + 1] : d; };
const flag = (k) => a.includes('--' + k);
const rnd = (n) => crypto.randomBytes(n).toString('hex').slice(0, n);

const secret = opt('secret', process.env.STRIPE_WEBHOOK_SECRET || 'whsec_fake_local_test_secret');
const url = opt('url', '');
if (!/\/webhook\/stripe\/[A-Za-z0-9_-]{20,}$/.test(url)) { console.error('pass --url with your per-user webhook URL (Settings -> Stripe)'); process.exit(2); }
const currency = opt('currency', 'usd').toLowerCase();
const zero = ['jpy', 'krw', 'vnd', 'clp'].includes(currency);
const amountMinor = Math.round(Number(opt('amount', '5')) * (zero ? 1 : 100));
const now = Math.floor(Date.now() / 1000);
const name = opt('name', 'Test Donor');
const fields = [];
if (!flag('no-name')) fields.push({ key: 'name', label: { custom: 'Your name', type: 'custom' }, optional: false, type: 'text', text: { default_value: null, maximum_length: null, minimum_length: null, value: name } });
fields.push({ key: 'message', label: { custom: 'Message', type: 'custom' }, optional: true, type: 'text', text: { default_value: null, maximum_length: null, minimum_length: null, value: opt('message', 'Great stream! This is a fake Stripe tip.') } });
const status = opt('status', 'paid');
const sessionId = 'cs_test_' + rnd(24);
const event = {
  id: opt('id', 'evt_' + rnd(24)),
  object: 'event',
  api_version: '2026-09-30',
  created: now,
  livemode: false,
  pending_webhooks: 1,
  request: { id: null, idempotency_key: null },
  type: opt('type', 'checkout.session.completed'),
  data: { object: {
    id: sessionId, object: 'checkout.session', amount_subtotal: amountMinor, amount_total: amountMinor,
    currency, custom_fields: fields, custom_text: { shipping_address: null, submit: null },
    customer: null, customer_creation: 'if_required',
    customer_details: { address: { country: 'US', postal_code: '12345' }, email: 'donor@example.com', name: 'Card Holder Name', phone: null, tax_exempt: 'none', tax_ids: [] },
    customer_email: null, livemode: false, metadata: {}, mode: 'payment',
    payment_intent: 'pi_' + rnd(24), payment_link: 'plink_' + rnd(24), payment_method_types: ['card'],
    payment_status: status, status: 'complete', submit_type: 'donate', subscription: null,
    success_url: null, total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 }, ui_mode: 'hosted_page', url: null,
  } },
};
const body = JSON.stringify(event);
const t = flag('old') ? now - 600 : now;
const sig = crypto.createHmac('sha256', flag('bad-sig') ? 'whsec_wrong' : secret).update(`${t}.${body}`).digest('hex');

fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${sig}` }, body })
  .then(async (r) => { console.log(r.status, await r.text()); console.log('event id:', event.id); process.exit(r.ok ? 0 : 1); })
  .catch((e) => { console.error('request failed:', e.message); process.exit(2); });
