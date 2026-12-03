// Any Solana wallet, for the pages that sign: /launch and /enroll.
//
// Wallets announce themselves through the Wallet Standard (Phantom, Solflare,
// Backpack, OKX, Jupiter, Coinbase, Glow, Trust and the rest do): this file
// speaks its two-event handshake directly, so no library and no build step.
// A wallet that only injects the older `window.solana`-style provider is the
// fallback. Every wallet is reduced to one session shape, and both pages sign
// through `signThenSend`: the wallet signs, this site sends (and resends), and
// the wallet's own send is the last resort. Nothing here holds a key.
(function (window) {
  'use strict';
  var CHAIN = 'solana:mainnet';
  var ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  var standard = [];       // Wallet Standard wallets, in the order they registered
  var listeners = [];      // called when the list of wallets changes
  var current = null;      // the connected session

  function base58(bytes) {
    bytes = Array.from(bytes);
    var digits = [];
    bytes.forEach(function (byte) {
      var carry = byte;
      for (var i = 0; i < digits.length; i++) { carry += digits[i] << 8; digits[i] = carry % 58; carry = (carry / 58) | 0; }
      while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    });
    var out = '';
    for (var k = 0; k < bytes.length && bytes[k] === 0; k++) { out += '1'; }
    for (var j = digits.length - 1; j >= 0; j--) { out += ALPHABET[digits[j]]; }
    return out;
  }
  function fromBase64(text) {
    var raw = window.atob(text), out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) { out[i] = raw.charCodeAt(i); }
    return out;
  }
  function changed() { listeners.forEach(function (fn) { try { fn(); } catch (e) { /* a listener's problem */ } }); }

  // -- Wallet Standard discovery ------------------------------------------
  function usable(wallet) {
    var f = wallet && wallet.features;
    return !!(f && f['standard:connect'] &&
      (f['solana:signTransaction'] || f['solana:signAndSendTransaction']) &&
      (wallet.chains || []).indexOf(CHAIN) !== -1);
  }
  function register() {
    var added = Array.prototype.slice.call(arguments).filter(function (w) {
      return usable(w) && standard.indexOf(w) === -1;
    });
    standard.push.apply(standard, added);
    if (added.length) { changed(); }
    return function unregister() {
      standard = standard.filter(function (w) { return added.indexOf(w) === -1; });
      changed();
    };
  }
  var api = Object.freeze({register: register});
  // Wallets that loaded after this script announce themselves with this event.
  window.addEventListener('wallet-standard:register-wallet', function (event) {
    try { event.detail(api); } catch (e) { /* a wallet's problem, not the page's */ }
  });
  // Wallets that loaded first are waiting for this one.
  try { window.dispatchEvent(new window.CustomEvent('wallet-standard:app-ready', {detail: api})); } catch (e) { /* no CustomEvent */ }
  // The handshake's earlier form: a `navigator.wallets` array of callbacks.
  try {
    var queued = window.navigator && window.navigator.wallets;
    if (Array.isArray(queued)) {
      queued.forEach(function (cb) { try { cb(api); } catch (e) { /* ignore */ } });
      queued.push = function () { Array.prototype.forEach.call(arguments, function (cb) { try { cb(api); } catch (e) { /* ignore */ } }); return 0; };
    }
  } catch (e) { /* read-only navigator */ }

  // -- Injected providers, the fallback -----------------------------------
  function legacy() {
    var found = [], seen = [];
    function add(name, p) {
      if (p && typeof p.connect === 'function' && seen.indexOf(p) === -1) { seen.push(p); found.push({name: name, kind: 'injected', provider: p}); }
    }
    add('Phantom', window.phantom && window.phantom.solana);
    add('Solflare', window.solflare && window.solflare.isSolflare ? window.solflare : null);
    add('Backpack', window.backpack && window.backpack.solana ? window.backpack.solana : window.backpack);
    var s = window.solana;
    if (s) { add(s.isPhantom ? 'Phantom' : s.isSolflare ? 'Solflare' : s.isBackpack ? 'Backpack' : 'Browser wallet', s); }
    return found;
  }

  // Every wallet the page can offer, the standard ones first. An injected
  // provider is hidden when the same wallet also registered the standard way.
  function list() {
    var out = standard.map(function (w) { return {name: String(w.name || 'Wallet'), kind: 'standard', wallet: w}; });
    var names = out.map(function (e) { return e.name.toLowerCase(); });
    legacy().forEach(function (e) {
      if (names.indexOf(e.name.toLowerCase()) === -1) { out.push(e); names.push(e.name.toLowerCase()); }
    });
    return out;
  }

  // -- Sessions ------------------------------------------------------------
  function rejected(e) {
    if (!e) { return false; }
    if (e.code === 4001 || e.rejected === true) { return true; }
    return /reject|denied|declined|cancel|closed by user/i.test(String(e.message || e));
  }
  function standardSession(entry) {
    var wallet = entry.wallet, f = wallet.features, account = null, watchers = [], off = null;
    function pick(accounts) {
      var mainnet = (accounts || []).filter(function (a) { return !a.chains || a.chains.indexOf(CHAIN) !== -1; });
      return mainnet[0] || (accounts || [])[0] || null;
    }
    var session = {
      name: entry.name, kind: 'standard',
      get address() { return account ? String(account.address) : null; },
      canSign: !!f['solana:signTransaction'], canSend: !!f['solana:signAndSendTransaction'],
      connect: async function () {
        var r = await f['standard:connect'].connect();
        account = pick((r && r.accounts) || wallet.accounts);
        if (!account) { throw Error('The wallet shared no Solana account.'); }
        if (f['standard:events'] && !off) {
          off = f['standard:events'].on('change', function (props) {
            if (!props || !props.accounts) { return; }
            account = pick(props.accounts);
            watchers.forEach(function (fn) { fn(session.address); });
          });
        }
        return session.address;
      },
      watch: function (fn) { watchers.push(fn); },
      // Raw bytes in, the wallet's signed transaction out (as bytes).
      signTransaction: async function (built) {
        var out = await f['solana:signTransaction'].signTransaction({account: account, transaction: fromBase64(built.transaction), chain: CHAIN});
        var first = Array.isArray(out) ? out[0] : out;
        var signed = first && (first.signedTransaction || first.transaction || first);
        return Array.from(signed);
      },
      signAndSend: async function (built) {
        var out = await f['solana:signAndSendTransaction'].signAndSendTransaction({account: account, transaction: fromBase64(built.transaction), chain: CHAIN});
        var first = Array.isArray(out) ? out[0] : out;
        var sig = first && (first.signature || first);
        return typeof sig === 'string' ? sig : base58(sig);
      }
    };
    return session;
  }
  function injectedSession(entry) {
    var p = entry.provider, watchers = [], address = null;
    var session = {
      name: entry.name, kind: 'injected',
      get address() { return address; },
      canSign: typeof p.request === 'function' || typeof p.signTransaction === 'function',
      canSend: typeof p.request === 'function',
      connect: async function () {
        var r = await p.connect();
        var key = (r && r.publicKey) || p.publicKey;
        if (!key) { throw Error('The wallet shared no Solana account.'); }
        address = key.toString();
        if (p.on) {
          p.on('accountChanged', function (k) { address = k ? k.toString() : null; watchers.forEach(function (fn) { fn(address); }); });
          p.on('disconnect', function () { address = null; watchers.forEach(function (fn) { fn(null); }); });
        }
        return address;
      },
      watch: function (fn) { watchers.push(fn); },
      // The injected API answers in several shapes; the server reads them all.
      signTransaction: async function (built) {
        var res = await p.request({method: 'signTransaction', params: {message: built.signable}});
        var signed = res && (res.transaction || res.signedTransaction || res.signature || res);
        if (signed && typeof signed.serialize === 'function') { signed = signed.serialize(); }
        if (signed && typeof signed !== 'string' && signed.length !== undefined) { signed = Array.from(signed); }
        return signed;
      },
      signAndSend: async function (built) {
        var res = await p.request({method: 'signAndSendTransaction', params: {message: built.signable}});
        return res && (res.signature || res);
      }
    };
    return session;
  }
  async function connect(entry) {
    var session = entry.kind === 'standard' ? standardSession(entry) : injectedSession(entry);
    await session.connect();
    current = session;
    return session;
  }

  // -- Signing -------------------------------------------------------------
  function validSignature(sig) { return typeof sig === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig); }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  // The wallet signs; `relay(body)` (the site's POST ?send=1) checks every
  // signature, sends, and answers {signature}. A wallet that dropped another
  // signer's signature gets a second try with its own signature alone, which
  // the server writes into the transaction it built. A wallet that cannot sign
  // without sending, or whose answer cannot be sent, sends it itself.
  // Resolves to {signature, via: 'relay'|'unconfirmed'|'wallet'}. 'unconfirmed'
  // means the relay never answered with a verdict, so the transaction may
  // have been sent: the signature is its id, and the page's confirmation poll
  // decides whether it landed. Only the relay's "Not sent" verdict proves it
  // was not. A rejection rethrows with `.rejected = true` and `.sent = false`;
  // anything after the wallet's own send began carries `.sent = 'unknown'`.
  async function signThenSend(session, built, relay) {
    var signed = null;
    if (session.canSign) {
      try { signed = await session.signTransaction(built); }
      catch (e) {
        if (rejected(e)) { e.rejected = true; e.sent = false; throw e; }
        if (!session.canSend) { e.sent = false; throw e; }
      }
    }
    if (typeof signed === 'string' || Array.isArray(signed)) {
      // Slot zero of a serialized transaction: one length byte, then 64 bytes.
      // A signature alone is 64 bytes. Either way it is the transaction's id.
      var own = Array.isArray(signed) ? (signed.length > 65 ? signed.slice(1, 65) : signed.length === 64 ? signed : null) : null;
      var id = own ? base58(own) : null;
      var tries = [signed];
      if (own && own !== signed) { tries.push(own); }
      var outcome = 'verdict';
      for (var t = 0; t < tries.length && outcome === 'verdict'; t++) {
        outcome = 'unknown';
        for (var attempt = 0; attempt < 3; attempt++) {
          try {
            var d = await relay({transaction: built.transaction, signed: tries[t]});
            if (validSignature(d && d.signature)) { return {signature: d.signature, via: 'relay'}; }
            break;
          } catch (e) {
            // "Not sent" is the server's verdict on this answer: try the next
            // shape. Anything else is the node, and the send may have gone
            // out, so ask again rather than move on.
            if (/^Not sent/.test(e.message || '')) { outcome = 'verdict'; break; }
            if (attempt < 2) { await sleep(1500); }
          }
        }
      }
      if (outcome === 'unknown' && id) { return {signature: id, via: 'unconfirmed'}; }
      var maybeSent = outcome === 'unknown';
    }
    if (!session.canSend) {
      var none = Error(maybeSent ? 'The site could not confirm sending this transaction; it may have been sent.'
        : 'This wallet signed, but the transaction could not be sent. Nothing was sent; try again.');
      none.sent = maybeSent ? 'unknown' : false; throw none;
    }
    try {
      var sig = await session.signAndSend(built);
      if (!validSignature(sig)) { throw Error('The wallet returned no usable transaction signature.'); }
      return {signature: sig, via: 'wallet'};
    } catch (e) {
      // After an unanswered relay, a "no" here does not undo what may have gone out.
      if (rejected(e) && !maybeSent) { e.rejected = true; e.sent = false; } else { e.rejected = false; e.sent = 'unknown'; }
      throw e;
    }
  }

  // -- Phones --------------------------------------------------------------
  // A phone browser has no wallet extension; the wallet apps open a page in
  // their own browser, where the wallet is present.
  function mobile() {
    var ua = (window.navigator && window.navigator.userAgent) || '';
    return /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  }
  function openIn(url) {
    var u = encodeURIComponent(url), ref = encodeURIComponent(window.location.origin || url);
    return [
      {name: 'Phantom', href: 'https://phantom.app/ul/browse/' + u + '?ref=' + ref},
      {name: 'Solflare', href: 'https://solflare.com/ul/v1/browse/' + u + '?ref=' + ref}
    ];
  }

  // -- A picker made of plain buttons -------------------------------------
  // Names only: wallet icons are data: URIs, which this site's image policy
  // does not load. Resolves with the chosen entry.
  function choose(container, entries, buttonClass) {
    return new Promise(function (resolve) {
      container.textContent = '';
      entries.forEach(function (entry) {
        var b = window.document.createElement('button');
        b.type = 'button'; b.className = buttonClass || 'btn-plain'; b.textContent = entry.name;
        b.addEventListener('click', function () { container.hidden = true; container.textContent = ''; resolve(entry); });
        container.appendChild(b);
      });
      container.hidden = false;
    });
  }

  window.CharlieWallet = {
    list: list,
    onChange: function (fn) { listeners.push(fn); },
    connect: connect,
    current: function () { return current; },
    signThenSend: signThenSend,
    rejected: rejected,
    mobile: mobile,
    openIn: openIn,
    choose: choose,
    base58: base58
  };
})(window);
