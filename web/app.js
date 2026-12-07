'use strict';
(() => {
  const $ = (s) => document.querySelector(s);
  const state = { me: null, tab: 'attendance', offset: 0, limit: 50, total: 0, syncing: false, refreshTimer: null };

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) { if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v); }
    for (const kid of kids) n.append(kid);
    return n;
  };

  const toast = (msg) => { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 4000); };

  const api = async (method, url, body) => {
    const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    let data = {}; try { data = await res.json(); } catch { /* empty body */ }
    if (res.status === 401 && url !== '/api/login') { showLogin(); throw new Error('Please sign in again'); }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  };

  const fmtLocal = (iso) => (iso ? new Date(iso).toLocaleString() : '-');
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const setPill = (node, text, cls) => { node.textContent = text; node.className = `pill ${cls || ''}`; };

  // ---- login / session ----
  const showLogin = () => { state.me = null; $('#app-view').classList.add('hidden'); $('#login-view').classList.remove('hidden'); $('#login-pass').value = ''; };

  const showApp = async (me) => {
    state.me = me;
    $('#login-view').classList.add('hidden'); $('#app-view').classList.remove('hidden');
    $('#whoami').textContent = `${me.user.username} (${me.user.role})`;
    $('#sync-btn').classList.toggle('hidden', !me.canSync);
    document.querySelectorAll('.admin-only').forEach((n) => n.classList.toggle('hidden', !me.canManageUsers));
    document.querySelectorAll('.viewall-only').forEach((n) => n.classList.toggle('hidden', me.user.role === 'viewer'));
    $('#d-date').value = $('#d-date').value || today();
    connectEvents();
    await refreshAll();
  };

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault(); $('#login-error').textContent = '';
    try {
      await api('POST', '/api/login', { username: $('#login-user').value, password: $('#login-pass').value });
      await showApp(await api('GET', '/api/me'));
    } catch (err) { $('#login-error').textContent = err.message; }
  });
  $('#logout-btn').addEventListener('click', async () => { try { await api('POST', '/api/logout'); } catch { /* ignore */ } if (state.es) { state.es.close(); state.es = null; } showLogin(); });

  // ---- status bar ----
  const loadStatus = async () => {
    const { devices } = await api('GET', '/api/status');
    const d = devices[0];
    const err = $('#st-error');
    if (!d) { setPill($('#st-bridge'), 'No device', 'warn'); setPill($('#st-device'), '-'); err.textContent = 'No device is registered yet (see README: add-device).'; err.classList.remove('hidden'); return; }
    setPill($('#st-bridge'), d.bridgeOnline ? 'Online' : 'Offline', d.bridgeOnline ? 'ok' : 'bad');
    setPill($('#st-device'), d.deviceReachable == null ? 'Unknown' : d.deviceReachable ? 'Reachable' : 'Unreachable', d.deviceReachable == null ? '' : d.deviceReachable ? 'ok' : 'bad');
    $('#st-lastpunch').textContent = d.lastPunchTime || '-';
    $('#st-lastsync').textContent = fmtLocal(d.lastSyncAt);
    $('#st-count').textContent = d.storedPunches.toLocaleString();
    const msg = !d.bridgeOnline ? 'The bridge is not reporting in. New punches will not appear until it is running.' : (d.lastError ? `Last problem: ${d.lastError}` : '');
    err.textContent = msg; err.classList.toggle('hidden', !msg);
  };

  // ---- attendance ----
  const rowsOrEmpty = (body, rows, cols, build) => {
    body.replaceChildren();
    if (!rows.length) { body.append(el('tr', {}, el('td', { class: 'empty', colspan: String(cols), text: 'Nothing to show yet' }))); return; }
    for (const r of rows) body.append(build(r));
  };

  const loadPunches = async () => {
    const q = new URLSearchParams({ limit: String(state.limit), offset: String(state.offset) });
    if ($('#f-from').value) q.set('from', $('#f-from').value);
    if ($('#f-to').value) q.set('to', $('#f-to').value);
    if ($('#f-user').value) q.set('user', $('#f-user').value);
    const data = await api('GET', `/api/punches?${q}`);
    state.total = data.total;
    rowsOrEmpty($('#punch-body'), data.rows, 5, (r) => el('tr', {}, el('td', { class: 'num', text: r.deviceTime }), el('td', { class: 'num', text: String(r.userId) }), el('td', { text: r.name || `User ${r.userId}` }), el('td', { text: r.method || '-' }), el('td', { text: r.status || '-' })));
    const from = data.total ? state.offset + 1 : 0, to = Math.min(state.offset + state.limit, data.total);
    $('#pg-info').textContent = `${from}-${to} of ${data.total.toLocaleString()}`;
    $('#pg-prev').disabled = state.offset === 0; $('#pg-next').disabled = state.offset + state.limit >= data.total;
  };
  $('#filters').addEventListener('submit', (e) => { e.preventDefault(); state.offset = 0; loadPunches().catch((x) => toast(x.message)); });
  $('#f-clear').addEventListener('click', () => { $('#f-from').value = ''; $('#f-to').value = ''; $('#f-user').value = ''; state.offset = 0; loadPunches().catch((x) => toast(x.message)); });
  $('#pg-prev').addEventListener('click', () => { state.offset = Math.max(0, state.offset - state.limit); loadPunches().catch((x) => toast(x.message)); });
  $('#pg-next').addEventListener('click', () => { state.offset += state.limit; loadPunches().catch((x) => toast(x.message)); });

  // ---- daily ----
  const loadDaily = async () => {
    const data = await api('GET', `/api/attendance/daily?date=${encodeURIComponent($('#d-date').value || today())}`);
    rowsOrEmpty($('#daily-body'), data.rows, 5, (r) => el('tr', {}, el('td', { class: 'num', text: String(r.userId) }), el('td', { text: r.name || `User ${r.userId}` }), el('td', { class: 'num', text: r.firstPunch.slice(11) }), el('td', { class: 'num', text: r.lastPunch.slice(11) }), el('td', { class: 'num', text: String(r.punches) })));
  };
  $('#daily-form').addEventListener('submit', (e) => { e.preventDefault(); loadDaily().catch((x) => toast(x.message)); });

  // ---- people & logins (admin) ----
  const loadPeople = async () => {
    await loadOffices();
    const { users } = await api('GET', '/api/users');
    rowsOrEmpty($('#people-body'), users, 2, (u) => {
      const input = el('input', { type: 'text', maxlength: '100', value: u.name || '', placeholder: `User ${u.userId}`, 'aria-label': `Name for user ${u.userId}` });
      const save = async () => { try { await api('PUT', `/api/users/${u.userId}`, { displayName: input.value }); toast(`Saved name for user ${u.userId}`); } catch (e) { toast(e.message); } };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
      input.addEventListener('change', save);
      return el('tr', {}, el('td', { class: 'num', text: String(u.userId) }), el('td', {}, input));
    });
    const logins = await api('GET', '/api/app-users');
    rowsOrEmpty($('#logins-body'), logins.users, 4, (u) => {
      const patch = async (b) => { try { await api('PATCH', `/api/app-users/${u.id}`, b); toast('Saved'); } catch (e) { toast(e.message); loadPeople(); } };
      const role = el('select', { 'aria-label': `Role for ${u.username}` }, ...['viewer', 'manager', 'admin'].map((r) => el('option', { value: r, text: r })));
      role.value = u.role; role.addEventListener('change', () => patch({ role: role.value }));
      const link = el('input', { type: 'number', min: '0', value: u.deviceUserId ?? '', 'aria-label': `Device user ID for ${u.username}` });
      link.addEventListener('change', () => patch({ deviceUserId: link.value === '' ? null : Number(link.value) }));
      const active = el('input', { type: 'checkbox', 'aria-label': `Active ${u.username}` }); active.checked = u.active;
      active.addEventListener('change', () => patch({ active: active.checked }));
      return el('tr', {}, el('td', { text: u.username }), el('td', {}, role), el('td', {}, link), el('td', {}, active));
    });
  };
  // ---- offices / pairing (admin) ----
  const showPairing = (officeName, data) => {
    $('#pair-title').textContent = `Pairing code for ${officeName}`;
    $('#pair-code').textContent = data.pairingCode;
    $('#pair-note').textContent = `Run SahayogiBridge.exe on the office PC and enter this code. It works once and expires at ${new Date(data.expiresAt).toLocaleTimeString()}.`;
    $('#pair-card').classList.remove('hidden');
  };
  const loadOffices = async () => {
    const { devices } = await api('GET', '/api/devices');
    rowsOrEmpty($('#offices-body'), devices, 6, (d) => {
      const btn = el('button', { type: 'button', class: 'ghost', text: d.paired ? 'Re-pair' : 'New code' });
      btn.addEventListener('click', async () => {
        if (d.paired && !confirm(`Re-pairing ${d.name} replaces its bridge token. The installed bridge stops working until the new code is entered on that PC. Continue?`)) return;
        try { showPairing(d.name, await api('POST', `/api/devices/${d.id}/pairing-code`)); } catch (e) { toast(e.message); }
      });
      const last = d.bridgeLastSeen ? fmtLocal(d.bridgeLastSeen) : (d.paired ? 'never' : '-');
      return el('tr', {}, el('td', { text: d.name }), el('td', { text: d.serial }), el('td', { text: d.timezone }), el('td', { text: d.paired ? `paired${d.bridgeVersion ? ` (v${d.bridgeVersion})` : ''}` : 'not paired yet' }), el('td', { text: last }), el('td', {}, btn));
    });
  };
  $('#newoffice-form').addEventListener('submit', async (e) => {
    e.preventDefault(); $('#no-error').textContent = '';
    try {
      const body = { name: $('#no-name').value }; if ($('#no-serial').value.trim()) body.serial = $('#no-serial').value.trim(); if ($('#no-tz').value.trim()) body.timezone = $('#no-tz').value.trim();
      const r = await api('POST', '/api/devices', body);
      showPairing(r.device.name, r);
      $('#no-name').value = ''; $('#no-serial').value = ''; $('#no-tz').value = '';
      loadOffices();
    } catch (err) { $('#no-error').textContent = err.message; }
  });

  $('#newlogin-form').addEventListener('submit', async (e) => {
    e.preventDefault(); $('#nl-error').textContent = '';
    try {
      await api('POST', '/api/app-users', { username: $('#nl-user').value, password: $('#nl-pass').value, role: $('#nl-role').value, deviceUserId: $('#nl-devuser').value === '' ? null : Number($('#nl-devuser').value) });
      $('#nl-user').value = ''; $('#nl-pass').value = ''; $('#nl-devuser').value = ''; toast('Login created'); loadPeople();
    } catch (err) { $('#nl-error').textContent = err.message; }
  });

  // ---- tabs ----
  const loaders = { attendance: loadPunches, daily: loadDaily, people: loadPeople };
  const showTab = (name) => {
    state.tab = name;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${name}`));
    loaders[name]().catch((e) => toast(e.message));
  };
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

  const refreshAll = async () => { await Promise.all([loadStatus(), loaders[state.tab]()]).catch((e) => toast(e.message)); };

  // ---- live updates ----
  const connectEvents = () => {
    if (state.es) return;
    const es = new EventSource('/api/events');
    state.es = es;
    const soon = () => { clearTimeout(state.refreshTimer); state.refreshTimer = setTimeout(refreshAll, 400); };
    for (const t of ['punches', 'status', 'sync', 'users']) es.addEventListener(t, soon);
    es.onerror = () => { /* the browser reconnects by itself; a 401 will show on the next API call */ };
  };

  // ---- Sync Attendance button ----
  const doSync = async () => {
    if (state.syncing) return;
    state.syncing = true; const btn = $('#sync-btn'), msg = $('#sync-msg');
    btn.disabled = true; msg.textContent = 'Requesting sync...';
    try {
      let r = await api('POST', '/api/sync-requests', {});
      if (r.reused) msg.textContent = 'A sync is already in progress...';
      for (let i = 0; i < 140 && (r.status === 'pending' || r.status === 'running'); i++) {
        msg.textContent = r.status === 'pending' ? 'Waiting for the bridge...' : 'Reading the device...';
        await new Promise((res) => setTimeout(res, 1000));
        r = await api('GET', `/api/sync-requests/${r.id}`);
      }
      if (r.status === 'done') msg.textContent = r.newPunches ? `Synced: ${r.newPunches} new punch${r.newPunches === 1 ? '' : 'es'}` : 'Synced: already up to date';
      else if (r.status === 'failed') msg.textContent = `Sync failed: ${r.error || 'unknown error'}`;
      else msg.textContent = 'Still waiting - check the Bridge status above';
      await refreshAll();
    } catch (e) { msg.textContent = `Sync failed: ${e.message}`; }
    finally { state.syncing = false; btn.disabled = false; }
  };
  $('#sync-btn').addEventListener('click', doSync);

  // ---- start ----
  (async () => {
    try { await showApp(await api('GET', '/api/me')); } catch { showLogin(); }
  })();
})();
