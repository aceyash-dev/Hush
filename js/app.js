/* Nullnote: UI controller. Crypto lives in crypto.js (window.NullnoteCrypto). */
(function () {
  'use strict';

  var C = window.NullnoteCrypto;
  var MAX_CHARS = 4000;
  var MIN_WORDS = 5;
  var BURN_SECONDS = 45;
  var HIDDEN_CLEAR_MS = 60 * 1000;
  var THEME_KEY = 'nullnote.theme';
  var PREFS_KEY = 'nullnote.delivery';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var reduceMotion = false;
  try { reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}

  function $(id) { return document.getElementById(id); }

  /* localStorage can throw in private windows or with blocked site data. Never let it break the page. */
  function readStore(key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } }
  function writeStore(key, value) { try { window.localStorage.setItem(key, value); } catch (e) {} }

  function setIcon(svg, name) {
    var use = svg && svg.querySelector('use');
    if (use) use.setAttribute('href', '#i-' + name);
  }

  function fmtDuration(s) { return s < 60 ? s + ' seconds' : Math.round(s / 60) + ' min'; }

  function fmtAbsolute(ms) {
    try {
      return new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    } catch (e) {
      return new Date(ms).toString();
    }
  }

  /* "11h 42m", "9m 05s" */
  function fmtRemaining(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    if (h > 0) return h + 'h ' + (m < 10 ? '0' : '') + m + 'm';
    return m + 'm ' + (s < 10 ? '0' : '') + s + 's';
  }

  /* Resolves once a custom element is defined. No timeout on purpose: if M3E never loads,
     prefs simply stay at their defaults, and nothing gets set before the upgrade. */
  function whenUpgraded(name) {
    return new Promise(function (resolve) {
      if (!window.customElements) { resolve(); return; }
      window.customElements.whenDefined(name).then(resolve);
    });
  }

  /* ---- state ---- */
  var mode = 'send';
  var booted = false;
  var sealing = false;
  var sealed = null;             // { url, meta }; held in memory only, never stored
  var recvState = 'idle';        // idle | reading | burned | broken
  var pendingPayload = null;
  var pendingTimer = null;       // meta waiting for "reveal" on hidden previews
  var decrypted = '';
  var failures = 0, lockedUntil = 0, lockTimer = null;
  var tickHandle = null, deadline = 0, totalMs = 0;
  var expiryHandle = null, activeExpiry = 0;
  var hiddenAt = 0;
  var movingTimer = null;

  /* ---- toast (M3E snackbar) ---- */
  var snackbar = $('snackbar'), snackTimer = null;
  function toast(msg) {
    snackbar.textContent = msg;
    snackbar.setAttribute('open', '');
    window.clearTimeout(snackTimer);
    snackTimer = window.setTimeout(function () { snackbar.removeAttribute('open'); }, 3600);
  }

  function copyText(text) {
    return new Promise(function (resolve) {
      function fallback() {
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.top = '-2000px';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          var ok = document.execCommand('copy');
          document.body.removeChild(ta);
          resolve(!!ok);
        } catch (e) { resolve(false); }
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { resolve(true); }, fallback);
      } else {
        fallback();
      }
    });
  }

  /* ---- routing: every screen has a real URL ---- */
  function go(target) {
    var current = location.hash || '#/';
    if (current === target) route(); else location.hash = target;
  }

  /* ---- theme ---- */
  var appTheme = $('appTheme');
  function applyTheme(next) {
    appTheme.setAttribute('scheme', next);
    document.documentElement.setAttribute('data-theme', next);
    setIcon($('themeIcon'), next === 'dark' ? 'sun' : 'moon');
    $('themeBtn').setAttribute('aria-label', next === 'dark' ? 'Use light theme' : 'Use dark theme');
  }
  function initTheme() {
    var saved = readStore(THEME_KEY), dark;
    if (saved === 'dark' || saved === 'light') {
      dark = saved === 'dark';
    } else {
      dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }
    applyTheme(dark ? 'dark' : 'light');
  }
  $('themeBtn').addEventListener('click', function () {
    var next = appTheme.getAttribute('scheme') === 'dark' ? 'light' : 'dark';
    writeStore(THEME_KEY, next);
    applyTheme(next);
  });

  /* ---- delivery switches (M3E m3e-switch uses the checked property) ---- */
  function isOn(sw) { return !!(sw && sw.checked); }
  function setOn(sw, on) { if (sw) sw.checked = on; }

  function syncTimedBlock() { $('durBlock').classList.toggle('show', isOn($('optTimed'))); }

  function savePrefs() {
    writeStore(PREFS_KEY, JSON.stringify({
      burn: isOn($('optBurn')),
      timed: isOn($('optTimed')),
      hide: isOn($('optHide')),
      duration: parseInt($('optDuration').value, 10) || 60
    }));
  }

  function loadPrefs() {
    var p = {};
    try { p = JSON.parse(readStore(PREFS_KEY) || '{}') || {}; } catch (e) { p = {}; }
    setOn($('optBurn'), p.burn === true);
    setOn($('optTimed'), p.timed === true);
    setOn($('optHide'), p.hide === true);
    if (C.DURATIONS.indexOf(p.duration) >= 0) $('optDuration').value = String(p.duration);
    syncTimedBlock();
  }

  ['optBurn', 'optTimed', 'optHide'].forEach(function (id) {
    $(id).addEventListener('change', function () {
      if (id === 'optTimed') syncTimedBlock();
      savePrefs();
    });
  });
  $('optDuration').addEventListener('change', savePrefs);

  /* Tapping the whole row flips its switch, not just the small knob. */
  document.querySelectorAll('.opt').forEach(function (row) {
    row.addEventListener('click', function (e) {
      if (e.target.closest('m3e-switch')) return;
      var sw = $(row.getAttribute('data-for'));
      setOn(sw, !isOn(sw));
      sw.dispatchEvent(new Event('change'));
    });
  });

  /* ---- Send / Receive segmented control with a gooey indicator ---- */
  var seg = $('seg'), blob = $('segBlob'), drip = $('segDrip');

  function animateSeg(toReceive) {
    if (reduceMotion || !blob.animate) return;
    var from = toReceive ? 0 : 100, to = toReceive ? 100 : 0, mid = (from + to) / 2;

    /* The goo filter only runs while the blobs move, so the resting pill stays crisp. */
    seg.classList.add('is-moving');
    window.clearTimeout(movingTimer);
    movingTimer = window.setTimeout(function () { seg.classList.remove('is-moving'); }, 850);

    blob.animate([
      { transform: 'translateX(' + from + '%) scaleX(1)' },
      { transform: 'translateX(' + mid + '%) scaleX(1.34)', offset: 0.5 },
      { transform: 'translateX(' + to + '%) scaleX(1)' }
    ], { duration: 560, easing: 'cubic-bezier(.3,1.15,.4,1)' });

    drip.animate([
      { transform: 'translateX(' + from + '%) scale(1)' },
      { transform: 'translateX(' + mid + '%) scale(.86)', offset: 0.5 },
      { transform: 'translateX(' + to + '%) scale(1)' }
    ], { duration: 760, delay: 90, easing: 'cubic-bezier(.25,.9,.3,1)' });
  }

  function setMode(next) {
    if (next === 'send' && recvState === 'reading') closeReading(false);
    var prev = mode;
    mode = next;
    var recv = next === 'receive';
    seg.setAttribute('data-mode', next);
    $('segSend').setAttribute('aria-checked', recv ? 'false' : 'true');
    $('segReceive').setAttribute('aria-checked', recv ? 'true' : 'false');
    $('panelSend').hidden = recv;
    $('panelReceive').hidden = !recv;
    if (booted && prev !== next) animateSeg(recv);
  }

  $('segSend').addEventListener('click', function () { go('#/'); });
  $('segReceive').addEventListener('click', function () { go('#/receive'); });
  $('home').addEventListener('click', function (e) { e.preventDefault(); go('#/'); });

  function showView(name) {
    var home = $('viewHome'), success = $('viewSuccess');
    var showHome = name === 'home';
    if (home.hidden === showHome || success.hidden === showHome) {
      home.hidden = !showHome;
      success.hidden = showHome;
      if (!reduceMotion) {
        var shown = showHome ? home : success;
        shown.classList.remove('view');
        void shown.offsetWidth;
        shown.classList.add('view');
      }
    }
    window.scrollTo(0, 0);
  }

  /* ---- composer ---- */
  var msgEl = $('message'), passEl = $('passphrase'), confirmEl = $('confirm'), sealBtn = $('sealBtn');

  function wordCount(v) {
    var t = (v || '').trim();
    return t ? t.split(/\s+/).length : 0;
  }
  function passOk(v) { return wordCount(v) >= MIN_WORDS; }
  function updateCount() { $('countText').textContent = msgEl.value.length + ' / ' + MAX_CHARS; }
  function updatePassHint() {
    var v = passEl.value, n = wordCount(v), hint = $('passHint');
    if (!v) hint.textContent = 'At least 5 words.';
    else if (n >= MIN_WORDS) hint.textContent = n + ' words. Good.';
    else hint.textContent = n + ' of 5 words.';
  }
  function flag(errEl, input, bad) {
    errEl.hidden = !bad;
    input.setAttribute('aria-invalid', bad ? 'true' : 'false');
  }
  function validateComposer() {
    var ok = true;
    var hasMsg = msgEl.value.trim().length > 0;
    flag($('msgErr'), msgEl, !hasMsg);
    if (!hasMsg) ok = false;
    var pOk = passOk(passEl.value);
    flag($('passErr'), passEl, !pOk);
    if (!pOk) ok = false;
    var mOk = !!confirmEl.value && confirmEl.value === passEl.value;
    flag($('confirmErr'), confirmEl, !mOk);
    if (!mOk) ok = false;
    return ok;
  }

  function setReveal(input, btn, show) {
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-label', show ? 'Hide passphrase' : 'Show passphrase');
    setIcon(btn.querySelector('svg'), show ? 'eye-closed' : 'eye');
  }
  [[passEl, $('revealPass')], [$('unlockPass'), $('revealUnlock')]].forEach(function (pair) {
    pair[1].addEventListener('click', function () {
      setReveal(pair[0], pair[1], pair[0].type === 'password');
      pair[0].focus();
    });
  });

  msgEl.addEventListener('input', function () {
    updateCount();
    if (msgEl.value.trim()) flag($('msgErr'), msgEl, false);
  });
  msgEl.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); seal(); }
  });
  passEl.addEventListener('input', function () {
    updatePassHint();
    if (passOk(passEl.value)) flag($('passErr'), passEl, false);
    if (confirmEl.value && confirmEl.value === passEl.value) flag($('confirmErr'), confirmEl, false);
  });
  confirmEl.addEventListener('input', function () {
    if (confirmEl.value === passEl.value) flag($('confirmErr'), confirmEl, false);
  });
  confirmEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); seal(); }
  });

  $('genBtn').addEventListener('click', function () {
    var p = C.generatePassphrase();
    passEl.value = p;
    confirmEl.value = p;
    setReveal(passEl, $('revealPass'), true);
    updatePassHint();
    flag($('passErr'), passEl, false);
    flag($('confirmErr'), confirmEl, false);
    copyText(p).then(function (ok) {
      toast(ok
        ? 'Generated and copied. Store it safely: it cannot be recovered.'
        : 'Generated. Copy it somewhere safe: it cannot be recovered.');
    });
  });

  $('clearBtn').addEventListener('click', function () {
    msgEl.value = '';
    passEl.value = '';
    confirmEl.value = '';
    setReveal(passEl, $('revealPass'), false);
    updateCount();
    updatePassHint();
    ['msgErr', 'passErr', 'confirmErr'].forEach(function (id) { $(id).hidden = true; });
    toast('Draft cleared.');
    msgEl.focus();
  });

  sealBtn.addEventListener('click', seal);
  $('composer').addEventListener('submit', function (e) { e.preventDefault(); seal(); });

  function seal() {
    if (sealing) return;
    if (!C.supported()) { toast('Encryption needs a current browser over https.'); return; }
    if (!validateComposer()) {
      toast('Check the highlighted fields.');
      (!msgEl.value.trim() ? msgEl : !passOk(passEl.value) ? passEl : confirmEl).focus();
      return;
    }
    sealing = true;
    sealBtn.disabled = true;
    $('sealLabel').textContent = 'Sealing…';
    var meta = {
      burn: isOn($('optBurn')),
      timed: isOn($('optTimed')),
      duration: parseInt($('optDuration').value, 10) || 60,
      hide: isOn($('optHide'))
    };
    C.encrypt(msgEl.value, passEl.value, meta).then(function (fragment) {
      var url;
      try {
        var u = new URL(location.href);
        u.hash = fragment.slice(1);
        url = u.href;
      } catch (e) {
        url = location.href.split('#')[0] + fragment;
      }
      /* Clear the plaintext and passphrase from the page once the ciphertext exists. */
      msgEl.value = '';
      passEl.value = '';
      confirmEl.value = '';
      setReveal(passEl, $('revealPass'), false);
      updateCount();
      updatePassHint();
      sealed = { url: url, meta: meta, expires: Date.now() + C.EXPIRY_MS };
      savePrefs();
      go('#/sealed');
    }).catch(function (err) {
      toast('Encryption failed. Try again.');
      if (window.console) console.warn('Nullnote encrypt:', err && err.name);
    }).then(function () {
      sealing = false;
      sealBtn.disabled = false;
      $('sealLabel').textContent = 'Seal message';
    });
  }

  /* ---- sealed screen ---- */
  function addChip(container, label, icon, delay) {
    var span = document.createElement('span');
    span.className = 'chip';
    span.style.animationDelay = delay + 'ms';
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'i');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '#i-' + icon);
    svg.appendChild(use);
    span.appendChild(svg);
    span.appendChild(document.createTextNode(label));
    container.appendChild(span);
  }

  function playBurst() {
    if (reduceMotion) return;
    var b = $('burst');
    b.classList.remove('go');
    void b.offsetWidth;
    b.classList.add('go');
  }

  function paintSealed() {
    if (!sealed) return;
    $('linkOutput').value = sealed.url;
    var chips = $('chips'), m = sealed.meta, n = 0;
    chips.textContent = '';
    addChip(chips, 'Expires ' + fmtAbsolute(sealed.expires), 'clock-circle', (n++) * 70);
    if (m.burn) addChip(chips, 'Burns after opening', 'flame', (n++) * 70);
    if (m.timed) addChip(chips, 'Closes in ' + fmtDuration(m.duration), 'clock-circle', (n++) * 70);
    if (m.hide) addChip(chips, 'Preview hidden', 'eye-closed', (n++) * 70);
    $('shareBtn').hidden = !navigator.share;
    playBurst();
  }

  function copyLink() {
    copyText($('linkOutput').value).then(function (ok) {
      if (ok) {
        $('copyLabel').textContent = 'Copied';
        window.setTimeout(function () { $('copyLabel').textContent = 'Copy encrypted link'; }, 2200);
        toast('Encrypted link copied.');
      } else {
        $('linkOutput').select();
        toast('Copy blocked. The link is selected, press Ctrl/Cmd+C.');
      }
    });
  }
  $('copyBtn').addEventListener('click', copyLink);
  $('copyBtn2').addEventListener('click', copyLink);

  $('shareBtn').addEventListener('click', function () {
    if (!navigator.share || !sealed) return;
    navigator.share({
      title: 'Nullnote',
      text: 'A sealed message. It expires in 12 hours. The passphrase comes separately.',
      url: sealed.url
    }).catch(function (err) {
      if (err && err.name !== 'AbortError') toast('Sharing was blocked. Copy the link instead.');
    });
  });

  $('newBtn').addEventListener('click', function () {
    sealed = null;
    $('linkOutput').value = '';
    go('#/');
  });

  /* ---- receive ---- */
  var brokenMessages = {
    format: 'The part after the # isn’t a Nullnote payload. A chat app may have cut it short, so copy the whole link again.',
    fields: 'This link has the right shape, but its encrypted fields are damaged or out of range, so it can’t be opened.',
    'too-large': 'This link is far larger than a Nullnote message should be, so it was refused unread.',
    future: 'This message was sealed by a newer version of Nullnote. Open it in an up-to-date copy of the app.',
    expired: 'This message expired. Nullnote deletes messages 12 hours after sealing, and this link can no longer be opened.',
    empty: 'There is no message in this address.'
  };

  function setRecvState(s) {
    recvState = s;
    $('recvIdle').hidden = s !== 'idle';
    $('readingView').hidden = s !== 'reading';
    $('burnedView').hidden = s !== 'burned';
    $('brokenView').hidden = s !== 'broken';
  }

  function showBroken(reason, code) {
    $('brokenText').textContent = brokenMessages[reason] || brokenMessages.format;
    var c = $('brokenCode');
    if (code) { c.textContent = code; c.hidden = false; } else { c.hidden = true; }
    setRecvState('broken');
  }

  function showMetaNote(meta, version) {
    var bits = [], text;
    if (meta.burn) bits.push('burns after opening');
    if (meta.timed) bits.push('closes after ' + fmtDuration(meta.duration));
    if (meta.hide) bits.push('keeps its preview hidden');
    text = bits.length ? 'The sender set this message to ' + bits.join(', ') + '.' : '';
    if (meta.expires) {
      text = (text ? text + ' ' : '') + 'It expires ' + fmtAbsolute(meta.expires) + ' (' + fmtRemaining(meta.expires - Date.now()) + ' left).';
    }
    if (version === 1) text = 'Sealed by an older VOIDPOST (v1). It will still open, and it has no 12-hour expiry.';
    if (version === 2) text = 'Sealed by an older VOIDPOST (v2). It will still open, and it has no 12-hour expiry.';
    $('readerMetaText').textContent = text;
    $('readerMeta').hidden = !text;
  }

  /* The link box wins when it holds something; otherwise the link that opened the page. */
  function resolvePayload() {
    var raw = $('linkInput').value.trim();
    if (!raw) return pendingPayload;
    var idx = raw.indexOf('#');
    var hash = idx >= 0 ? raw.slice(idx) : (raw.charAt(0) === '#' ? raw : '#' + raw);
    var parsed = C.parse(hash);
    flag($('linkErr'), $('linkInput'), !parsed.ok);
    if (!parsed.ok) return null;
    pendingPayload = parsed.payload;
    $('fingerprint').textContent = 'Payload ' + parsed.fingerprint;
    showMetaNote(parsed.payload.meta, parsed.payload.version);
    return pendingPayload;
  }

  function startLock() {
    failures++;
    var delay = Math.min(1000 * Math.pow(2, failures - 1), 8000);
    lockedUntil = Date.now() + delay;
    var btn = $('openBtn');
    btn.disabled = true;
    window.clearTimeout(lockTimer);
    lockTimer = window.setTimeout(function () {
      btn.disabled = false;
      $('openLabel').textContent = 'Open message';
    }, delay);
    $('openLabel').textContent = 'Wait ' + Math.ceil(delay / 1000) + 's…';
  }

  function openMessage() {
    if (Date.now() < lockedUntil) return;
    if (!C.supported()) { toast('Decryption needs a current browser over https.'); return; }
    var payload = resolvePayload();
    if (!payload) { $('linkInput').focus(); return; }
    if (C.isExpired(payload.meta)) { pendingPayload = null; showBroken('expired', null); return; }
    var passInput = $('unlockPass'), pass = passInput.value;
    if (!pass) { flag($('unlockErr'), passInput, true); passInput.focus(); return; }
    flag($('unlockErr'), passInput, false);

    var btn = $('openBtn');
    btn.disabled = true;
    $('openLabel').textContent = 'Decrypting…';
    C.decrypt(payload, pass).then(function (text) {
      failures = 0;
      btn.disabled = false;
      $('openLabel').textContent = 'Open message';
      passInput.value = '';
      showReading(text, payload.meta);
    }).catch(function (err) {
      btn.disabled = false;
      $('openLabel').textContent = 'Open message';
      flag($('unlockErr'), passInput, true);
      toast(err && err.name === 'OperationError'
        ? 'Wrong passphrase. The message stayed sealed.'
        : 'Could not decrypt this message.');
      startLock();
    });
  }

  $('openBtn').addEventListener('click', openMessage);
  $('unlockPass').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); openMessage(); }
  });
  $('unlockPass').addEventListener('input', function () { flag($('unlockErr'), $('unlockPass'), false); });
  $('linkInput').addEventListener('input', function () { flag($('linkErr'), $('linkInput'), false); });

  $('pasteBtn').addEventListener('click', function () {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      toast('Clipboard is blocked here. Paste with Ctrl/Cmd+V.');
      return;
    }
    navigator.clipboard.readText().then(function (t) {
      $('linkInput').value = (t || '').trim();
      pendingPayload = null;
      resolvePayload();
      $('unlockPass').focus();
    }, function () {
      toast('Clipboard is blocked here. Paste with Ctrl/Cmd+V.');
    });
  });

  /* ---- reading ---- */
  var messageBody = $('messageBody'), cover = $('cover'), timerRow = $('timerRow');

  function renderMessage() {
    messageBody.textContent = decrypted;
    messageBody.classList.remove('reveal-anim');
    if (!reduceMotion) {
      void messageBody.offsetWidth;
      messageBody.classList.add('reveal-anim');
    }
  }

  function stopTimer() {
    if (tickHandle) { window.clearInterval(tickHandle); tickHandle = null; }
    deadline = 0;
    totalMs = 0;
    timerRow.hidden = true;
  }

  function startTimer(seconds, label) {
    stopTimer();
    totalMs = seconds * 1000;
    deadline = Date.now() + totalMs;
    timerRow.hidden = false;
    function paint() {
      var left = Math.max(0, deadline - Date.now());
      var s = Math.ceil(left / 1000);
      $('timerText').textContent = label + ' ' + Math.floor(s / 60) + ':' + (s % 60 < 10 ? '0' : '') + (s % 60);
      $('timerBar').style.transform = 'scaleX(' + (left / totalMs) + ')';
      if (left <= 0) {
        burnNow(label === 'Burns in'
          ? 'The message burned after reading. The decrypted text has been cleared from this tab.'
          : 'The session ended. The decrypted text has been cleared from this tab.');
      }
    }
    paint();
    tickHandle = window.setInterval(paint, 250);
  }

  function beginSession(meta) {
    var seconds = 0, label = '';
    if (meta.burn) { seconds = BURN_SECONDS; label = 'Burns in'; }
    if (meta.timed && (!seconds || meta.duration < seconds)) { seconds = meta.duration; label = 'Session ends in'; }
    if (seconds) startTimer(seconds, label); else stopTimer();
  }

  /* The 12-hour expiry runs for the whole time a message is open, hidden preview included. */
  function stopExpiry() {
    if (expiryHandle) { window.clearInterval(expiryHandle); expiryHandle = null; }
    activeExpiry = 0;
    $('expiryPill').hidden = true;
  }

  function startExpiry(expires) {
    stopExpiry();
    if (!expires) return;
    activeExpiry = expires;
    var pill = $('expiryPill');
    pill.hidden = false;
    function paint() {
      var left = activeExpiry - Date.now();
      if (left <= 0) {
        burnNow('This message expired after 12 hours. The decrypted text has been cleared from this tab.');
        return;
      }
      $('expiryText').textContent = 'Expires in ' + fmtRemaining(left);
    }
    paint();
    expiryHandle = window.setInterval(paint, 1000);
  }

  function showReading(text, meta) {
    decrypted = text;
    setRecvState('reading');
    var bits = [];
    if (meta.burn) bits.push('burns after opening');
    if (meta.timed) bits.push('session ' + fmtDuration(meta.duration));
    $('paperMeta').textContent = 'Read locally · nothing was uploaded' + (bits.length ? ' · ' + bits.join(' · ') : '');
    $('readingNote').textContent = (meta.burn || meta.timed)
      ? 'This view clears itself when the timer runs out. Copy anything you need before then.'
      : 'Clearing this view removes the text from this tab.';
    startExpiry(meta.expires);
    if (meta.hide) {
      messageBody.textContent = '';
      cover.hidden = false;
      pendingTimer = meta;
      $('revealBtn').focus({ preventScroll: true });
    } else {
      renderMessage();
      cover.hidden = true;
      pendingTimer = null;
      beginSession(meta);
    }
    window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
  }

  $('revealBtn').addEventListener('click', function () {
    cover.hidden = true;
    renderMessage();
    if (pendingTimer) { beginSession(pendingTimer); pendingTimer = null; }
  });

  $('copyMsgBtn').addEventListener('click', function () {
    if (!decrypted) return;
    if (!cover.hidden) { toast('Reveal the message first.'); return; }
    copyText(decrypted).then(function (ok) {
      toast(ok ? 'Message copied.' : 'Copy blocked. Select the text to copy it.');
    });
  });

  /* Wipe the text from the DOM and from JS references. */
  function wipe() {
    stopTimer();
    stopExpiry();
    decrypted = '';
    messageBody.textContent = '';
    pendingPayload = null;
    pendingTimer = null;
  }

  function burnNow(reason) {
    wipe();
    $('burnedText').textContent = reason;
    setRecvState('burned');
    if (location.hash !== '#/receive') history.replaceState(null, '', '#/receive');
  }

  function closeReading(announce) {
    wipe();
    setRecvState('idle');
    if (announce) {
      if (location.hash !== '#/receive') history.replaceState(null, '', '#/receive');
      toast('Message cleared from this tab.');
    }
  }

  $('burnBtn').addEventListener('click', function () {
    burnNow('Burned by you. The decrypted text has been cleared from this tab.');
  });
  $('burnedNew').addEventListener('click', resetReceive);
  $('brokenBack').addEventListener('click', resetReceive);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && recvState === 'reading') closeReading(true);
  });

  /* Leave the tab in the background for a minute and the open message is cleared. */
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }
    if (recvState === 'reading' && hiddenAt && Date.now() - hiddenAt >= HIDDEN_CLEAR_MS) {
      burnNow('Cleared because the tab was in the background for over a minute.');
    }
    hiddenAt = 0;
  });

  function resetReceive() {
    wipe();
    $('linkInput').value = '';
    $('unlockPass').value = '';
    setReveal($('unlockPass'), $('revealUnlock'), false);
    $('readerMeta').hidden = true;
    $('fingerprint').textContent = '';
    flag($('linkErr'), $('linkInput'), false);
    flag($('unlockErr'), $('unlockPass'), false);
    setRecvState('idle');
    if (location.hash !== '#/receive') history.replaceState(null, '', '#/receive');
  }

  function route() {
    var h = location.hash || '';

    if (h === '#/sealed') {
      if (sealed) {
        paintSealed();
        showView('success');
        return;
      }
      history.replaceState(null, '', '#/');
      toast('That sealed link only existed on the previous screen, so it is gone.');
    }

    if (h === '#/receive') {
      showView('home');
      setMode('receive');
      if (recvState !== 'reading') setRecvState('idle');
      return;
    }

    if (h === '' || h === '#' || h === '#/') {
      if (recvState === 'reading') closeReading(false);
      showView('home');
      setMode('send');
      return;
    }

    /* Anything else is treated as an encrypted payload. */
    var parsed = C.parse(h);
    showView('home');
    if (!parsed.ok) {
      if (parsed.reason === 'empty') { setMode('send'); return; }
      setMode('receive');
      showBroken(parsed.reason, h.length > 64 ? h.slice(0, 64) + '…' : h);
      return;
    }
    if (recvState === 'reading') wipe();
    setMode('receive');
    setRecvState('idle');
    if (C.isExpired(parsed.payload.meta)) {
      pendingPayload = null;
      showBroken('expired', null);
      return;
    }
    $('linkInput').value = location.href;
    pendingPayload = parsed.payload;
    $('fingerprint').textContent = 'Payload ' + parsed.fingerprint;
    showMetaNote(parsed.payload.meta, parsed.payload.version);
    $('unlockPass').focus({ preventScroll: true });
  }

  window.addEventListener('hashchange', route);

  /* ---- boot ---- */
  function init() {
    initTheme();
    updateCount();
    updatePassHint();
    if (!C.supported()) {
      $('privacyPill').classList.add('is-bad');
      $('cryptoBanner').hidden = false;
      sealBtn.disabled = true;
      $('openBtn').disabled = true;
    }
    route();
    booted = true;
    /* Switch state must be set after M3E upgrades the element, or the property gets shadowed. */
    whenUpgraded('m3e-switch').then(loadPrefs);
  }

  init();
})();
