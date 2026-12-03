// web/assets/wallet.js, run under vm against fake wallets of every kind the
// pages meet: Wallet Standard wallets registered before and after the page,
// injected-only providers, wallets that answer with a signature alone, wallets
// that can only sign-and-send, and users who say no.
// Run: node --test tests/
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Values built inside the vm carry its prototypes; compare them as data.
const same = (actual, expected, msg) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, msg);
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'web', 'assets', 'wallet.js'), 'utf8');
const ADDRESS = 'DqP9Wb6ppiYWTxDiJMMzo3HDM6eT4GEwP1S3Ak1htmwj';
const SIG = '5'.repeat(88);
const BUILT = {transaction: Buffer.from([2, ...new Array(128).fill(0), 9, 9, 9]).toString('base64'), signable: 'xyz'};

function load({before = [], legacy = {}, ua = 'Mozilla/5.0 (Windows NT 10.0)'} = {}) {
  const handlers = {};
  const window = {
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    dispatchEvent(event) { (handlers[event.type] || []).forEach(fn => fn(event)); return true; },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    navigator: {userAgent: ua},
    location: {origin: 'https://charlieprotocol.fun', href: 'https://charlieprotocol.fun/launch'},
    document: {createElement: () => ({hidden: false, textContent: '', addEventListener(t, f) { this.click = f; }})},
    ...legacy,
  };
  // Wallets that loaded first wait for app-ready, as real ones do.
  before.forEach(w => window.addEventListener('wallet-standard:app-ready', e => e.detail.register(w)));
  vm.runInNewContext(SOURCE, {window, setTimeout: fn => { fn(); return 0; }, Promise, Array, Uint8Array, Object, String, Error, encodeURIComponent});
  return {
    window, W: window.CharlieWallet,
    // A wallet loading after the page announces itself.
    late(w) { window.dispatchEvent({type: 'wallet-standard:register-wallet', detail: api => api.register(w)}); },
  };
}

function standardWallet(name, {sign = 'tx', send = true, chains = ['solana:mainnet'], reject = false} = {}) {
  const calls = {sign: 0, send: 0, changes: []};
  const account = {address: ADDRESS, chains: ['solana:mainnet']};
  const features = {
    'standard:connect': {connect: async () => ({accounts: [account]})},
    'standard:events': {on: (ev, fn) => { calls.changes.push(fn); return () => {}; }},
  };
  if (sign) {
    features['solana:signTransaction'] = {signTransaction: async ({transaction, chain}) => {
      calls.sign++; assert.equal(chain, 'solana:mainnet'); assert.ok(transaction instanceof Uint8Array);
      if (reject) { throw Object.assign(new Error('User rejected the request.'), {code: 4001}); }
      if (sign === 'unsupported') { throw new Error('method not supported'); }
      const out = Uint8Array.from(transaction); out.fill(7, 1, 65);
      return [{signedTransaction: out}];
    }};
  }
  if (send) {
    features['solana:signAndSendTransaction'] = {signAndSendTransaction: async () => { calls.send++; return [{signature: new Uint8Array(64).fill(1)}]; }};
  }
  return {wallet: {name, version: '1.0.0', icon: 'data:image/svg+xml,', chains, accounts: [], features}, calls};
}

test('base58 matches known vectors', () => {
  const {W} = load();
  assert.equal(W.base58([0, 0, 1]), '112');
  assert.equal(W.base58(Buffer.from('hello world')), 'StV1DL6CwTryKyV');
  assert.equal(W.base58(new Uint8Array(32)), '1'.repeat(32));
});

test('finds standard wallets registered before and after the page, skips unusable ones', () => {
  const early = standardWallet('Backpack'), wrongChain = standardWallet('DevnetOnly', {chains: ['solana:devnet']});
  const noSign = standardWallet('NoSign', {sign: null, send: false});
  const {W, late} = load({before: [early.wallet, wrongChain.wallet, noSign.wallet]});
  same(W.list().map(e => e.name), ['Backpack']);
  let told = 0; W.onChange(() => told++);
  late(standardWallet('OKX Wallet').wallet);
  same(W.list().map(e => e.name), ['Backpack', 'OKX Wallet']);
  assert.equal(told, 1);
});

test('an injected provider is offered alone, and hidden when the same wallet registered the standard way', () => {
  const phantom = {isPhantom: true, connect: async () => ({publicKey: {toString: () => ADDRESS}})};
  same(load({legacy: {phantom: {solana: phantom}, solana: phantom}}).W.list().map(e => e.name + ':' + e.kind), ['Phantom:injected']);
  const both = load({before: [standardWallet('Phantom').wallet], legacy: {phantom: {solana: phantom}}});
  same(both.W.list().map(e => e.name + ':' + e.kind), ['Phantom:standard']);
});

test('standard wallet: signs, the site relays, the relay signature is returned', async () => {
  const w = standardWallet('Solflare'), {W} = load({before: [w.wallet]});
  const s = await W.connect(W.list()[0]);
  assert.equal(s.address, ADDRESS);
  const bodies = [];
  const r = await W.signThenSend(s, BUILT, async body => { bodies.push(body); return {signature: SIG}; });
  same(r, {signature: SIG, via: 'relay'});
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].transaction, BUILT.transaction);
  assert.equal(bodies[0].signed.length, 132);
  assert.equal(w.calls.send, 0);
});

test('a wallet that dropped the other signature gets a retry with its own signature alone', async () => {
  const w = standardWallet('Jupiter'), {W} = load({before: [w.wallet]});
  const s = await W.connect(W.list()[0]);
  const bodies = [];
  const r = await W.signThenSend(s, BUILT, async body => {
    bodies.push(body);
    if (body.signed.length !== 64) { throw new Error('Not sent: signature 2 of 2 is missing.'); }
    return {signature: SIG};
  });
  assert.equal(r.via, 'relay');
  same(bodies.map(b => b.signed.length), [132, 64]);
  assert.ok(bodies[1].signed.every(b => b === 7));
});

test('a rejection sends nothing and says so', async () => {
  const w = standardWallet('Backpack', {reject: true}), {W} = load({before: [w.wallet]});
  const s = await W.connect(W.list()[0]);
  let relayed = 0;
  await assert.rejects(W.signThenSend(s, BUILT, async () => { relayed++; }), e => e.rejected === true && e.sent === false);
  assert.equal(relayed, 0); assert.equal(w.calls.send, 0);
  assert.ok(W.rejected(new Error('Approval Denied')));
  assert.ok(!W.rejected(new Error('Network down')));
});

test('a send-only wallet sends itself; its signature bytes come back as base58', async () => {
  const w = standardWallet('Glow', {sign: null}), {W} = load({before: [w.wallet]});
  const s = await W.connect(W.list()[0]);
  const r = await W.signThenSend(s, BUILT, async () => { throw new Error('relay must not be called'); });
  assert.equal(r.via, 'wallet');
  assert.equal(r.signature, W.base58(new Uint8Array(64).fill(1)));
});

test('a relay that never answers with a verdict returns the transaction id for the page to confirm, without a second prompt', async () => {
  const w = standardWallet('Phantom'), {W} = load({before: [w.wallet]});
  const s = await W.connect(W.list()[0]);
  let tries = 0;
  const r = await W.signThenSend(s, BUILT, async () => { tries++; throw new Error('The chain did not take it just now'); });
  same(r, {signature: W.base58(new Uint8Array(64).fill(7)), via: 'unconfirmed'});
  assert.equal(tries, 3);  // the whole transaction only: no verdict, so no other shape
  assert.equal(w.calls.send, 0);
});

test('verdicts on both shapes fall back to the wallet’s own send', async () => {
  const w = standardWallet('Phantom'), {W} = load({before: [w.wallet]});
  const s = await W.connect(W.list()[0]);
  let tries = 0;
  const r = await W.signThenSend(s, BUILT, async () => { tries++; throw new Error('Not sent: signature 1 of 2 does not match this transaction.'); });
  assert.equal(r.via, 'wallet'); assert.equal(tries, 2); assert.equal(w.calls.send, 1);
});

test('after an unanswered relay, a refused fallback is unknown, never "nothing sent"', async () => {
  const p = {connect: async () => ({publicKey: {toString: () => ADDRESS}}), on() {},
    request: async req => {
      if (req.method === 'signTransaction') { return {signature: '4'.repeat(87)}; }
      throw Object.assign(new Error('User rejected the request.'), {code: 4001});
    }};
  const {W} = load({legacy: {solana: p}});
  const s = await W.connect(W.list()[0]);
  await assert.rejects(W.signThenSend(s, BUILT, async () => { throw new Error('timeout'); }),
    e => e.sent === 'unknown' && e.rejected === false);
});

test('injected provider: its signTransaction answer is passed to the relay as given', async () => {
  const sigOnly = '4'.repeat(87), requests = [];
  const p = {isPhantom: true, connect: async () => ({publicKey: {toString: () => ADDRESS}}), on() {},
    request: async req => { requests.push(req); return {signature: sigOnly, publicKey: ADDRESS}; }};
  const {W} = load({legacy: {phantom: {solana: p}}});
  const s = await W.connect(W.list()[0]);
  const bodies = [];
  const r = await W.signThenSend(s, BUILT, async body => { bodies.push(body); return {signature: SIG}; });
  assert.equal(r.signature, SIG);
  assert.equal(requests[0].method, 'signTransaction');
  assert.equal(requests[0].params.message, 'xyz');
  assert.equal(bodies[0].signed, sigOnly);
});

test('account changes reach the page', async () => {
  const w = standardWallet('Backpack'), {W} = load({before: [w.wallet]});
  const s = await W.connect(W.list()[0]);
  const seen = []; s.watch(a => seen.push(a));
  w.calls.changes[0]({accounts: [{address: '11111111111111111111111111111111', chains: ['solana:mainnet']}]});
  same(seen, ['11111111111111111111111111111111']);
  assert.equal(W.current().address, '11111111111111111111111111111111');
});

test('phones get open-in-wallet links for this page', () => {
  const {W} = load({ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'});
  assert.ok(W.mobile());
  const links = W.openIn('https://charlieprotocol.fun/launch');
  same(links.map(l => l.name), ['Phantom', 'Solflare']);
  assert.equal(links[0].href, 'https://phantom.app/ul/browse/https%3A%2F%2Fcharlieprotocol.fun%2Flaunch?ref=https%3A%2F%2Fcharlieprotocol.fun');
  assert.ok(!load().W.mobile());
});

test('both signing pages load wallet.js before their own script and keep no Phantom-only path', () => {
  for (const page of ['launch.html', 'enroll.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', page), 'utf8');
    const at = html.indexOf('assets/wallet.js'), inline = html.indexOf('<script>', at);
    assert.ok(at > 0 && inline > at, page + ' loads wallet.js before its script');
    assert.ok(!/function provider\(\)|Install Phantom or Solflare|Phantom or Solflare can/.test(html), page);
    assert.ok(html.includes('id="walletPicker"'), page);
  }
});
