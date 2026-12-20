/* Rally Συνοδηγός — χάρτης, GPS, δρομολόγηση, φωνή */
{
  'use strict';
  const $ = id => document.getElementById(id);
  const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
  const NOMINATIM = 'https://nominatim.openstreetmap.org/search';

  /* ---------- Ρυθμίσεις ---------- */
  const DEF = { lead: 6, rate: 1.15, simSpeed: 80, contListen: false, avoidMotorway: false, voiceURI: '' };
  let S = Object.assign({}, DEF);
  try { Object.assign(S, JSON.parse(localStorage.getItem('rally-settings') || '{}')); } catch (e) {}
  const save = () => { try { localStorage.setItem('rally-settings', JSON.stringify(S)); } catch (e) {} };

  /* ---------- Κατάσταση ---------- */
  let pos = null, lastFix = null;
  let route = null, routeInfo = null, dest = null;
  let navigating = false, simulating = false, simTimer = null, simS = 0, simV = 0;
  let hint = null, sUser = 0, spoken = new Set(), lastCall = '', offCount = 0, lastReroute = 0;
  let follow = true, muted = false, wakeLock = null;

  /* ---------- Χάρτης ---------- */
  const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([37.98, 23.73], 12);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© OpenStreetMap'
  }).addTo(map);
  const meIcon = L.divIcon({
    className: 'me', iconSize: [28, 28], iconAnchor: [14, 14],
    html: '<svg viewBox="0 0 28 28"><circle cx="14" cy="14" r="13" fill="#1a73e8" stroke="#fff" stroke-width="2"/><path d="M14 5l6 14-6-3-6 3z" fill="#fff"/></svg>'
  });
  const meMarker = L.marker([0, 0], { icon: meIcon, interactive: false });
  let routeLine = null, destMarker = null;
  const noteLayer = L.layerGroup().addTo(map);
  map.on('dragstart', () => { follow = false; });
  map.on('contextmenu', e => {
    if (navigating) return;
    setDestination({ lat: e.latlng.lat, lon: e.latlng.lng, name: 'Σημείο στον χάρτη' });
  });

  const GRADE_COLOR = { H: '#ff4b3a', SQ: '#ff4b3a', 1: '#ff4b3a', 2: '#ff6a2a', 3: '#ff9a1f', 4: '#ffc21a', 5: '#ffd400', 6: '#7fd36b' };
  const GRADE_SPEED = { H: 25, SQ: 25, 1: 35, 2: 45, 3: 60, 4: 75, 5: 95, 6: 115 };

  /* ---------- Βοηθητικά ---------- */
  let toastT;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms || 3500);
  }
  const norm = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.,!;·]/g, ' ').replace(/\s+/g, ' ').trim();
  const km = m => m >= 1000 ? (m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',') + ' km' : Math.round(m) + ' m';
  const mins = s => { const m = Math.round(s / 60); return m < 60 ? m + ' λεπτά' : Math.floor(m / 60) + ' ώ ' + (m % 60) + ' λ'; };
  function hav(a, b, c, d) {
    const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(x));
  }
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------- Ομιλία ---------- */
  let voices = [], speaking = false;
  function loadVoices() {
    if (!('speechSynthesis' in window)) return;
    voices = speechSynthesis.getVoices();
    const el = voices.filter(v => /^el/i.test(v.lang)), rest = voices.filter(v => !/^el/i.test(v.lang));
    $('voice').innerHTML = '<option value="">Αυτόματα (ελληνική)</option>' +
      el.concat(rest).map(v => `<option value="${esc(v.voiceURI)}">${esc(v.name)} (${esc(v.lang)})</option>`).join('');
    $('voice').value = S.voiceURI;
  }
  if ('speechSynthesis' in window) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; }

  function say(text, urgent) {
    if (muted || !('speechSynthesis' in window) || !text) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'el-GR'; u.rate = S.rate;
    const v = voices.find(x => x.voiceURI === S.voiceURI) || voices.find(x => /^el/i.test(x.lang));
    if (v) u.voice = v;
    u.onstart = () => { speaking = true; };
    u.onend = u.onerror = () => { speaking = speechSynthesis.speaking; };
    if (urgent) speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  /* ---------- Αναγνώριση φωνής ---------- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, wantListen = false;
  function startListen() {
    if (!SR) { toast('Ο browser δεν υποστηρίζει φωνητικές εντολές. Δοκίμασε Chrome ή Safari.'); return; }
    wantListen = true;
    rec = new SR();
    rec.lang = 'el-GR'; rec.interimResults = true; rec.maxAlternatives = 3; rec.continuous = S.contListen;
    rec.onstart = () => { $('micBtn').classList.add('on'); };
    rec.onresult = e => {
      if (S.contListen && speaking) return; // να μην «ακούει» τον εαυτό του
      const r = e.results[e.results.length - 1];
      $('heard').hidden = false; $('heard').textContent = '«' + r[0].transcript + '»';
      if (r.isFinal) {
        const alts = Array.from(r).map(a => a.transcript);
        handleCommand(alts);
        setTimeout(() => { $('heard').hidden = true; }, 2500);
      }
    };
    rec.onerror = e => {
      if (e.error === 'not-allowed') { toast('Δεν δόθηκε άδεια μικροφώνου.'); wantListen = false; }
      else if (e.error !== 'no-speech' && e.error !== 'aborted') toast('Σφάλμα φωνής: ' + e.error);
    };
    rec.onend = () => {
      $('micBtn').classList.remove('on');
      if (S.contListen && wantListen) setTimeout(() => { if (wantListen) try { rec.start(); } catch (e) {} }, 300);
    };
    try { rec.start(); } catch (e) {}
  }
  function stopListen() { wantListen = false; if (rec) try { rec.stop(); } catch (e) {} }

  function handleCommand(alts) {
    for (const raw of alts) {
      const t = norm(raw);
      let m;
      if ((m = t.match(/^(?:πηγαινε με|πηγαινε|πλοηγηση|οδηγησε με|διαδρομη|παμε)\s+(?:σε |στο |στη |στην |στον |στα |στους |στις |για |προς )?(.+)$/))) {
        $('q').value = m[1]; searchAndRoute(m[1], true); return;
      }
      if (/^(σταματα|τελος|ακυρωση|στοπ|σταματησε)/.test(t)) { stopNav(); say('Σταμάτησα.'); return; }
      if (/^(ξεκινα|εκκινηση|παμε|φυγαμε|ξεκινημα)$/.test(t)) { if (route) startNav(); else say('Δεν υπάρχει διαδρομή.'); return; }
      if (/(επαναλαβε|ξανα|τι ειπες|ξαναπες)/.test(t)) { say(lastCall || 'Δεν έχω πει τίποτα ακόμα.', true); return; }
      if (/πιο νωρις|νωριτερα/.test(t)) { setLead(S.lead + 1); say('Εκφώνηση ' + S.lead + ' δευτερόλεπτα νωρίτερα.'); return; }
      if (/πιο αργα|αργοτερα|πιο κοντα/.test(t)) { setLead(S.lead - 1); say('Εκφώνηση ' + S.lead + ' δευτερόλεπτα νωρίτερα.'); return; }
      if (/(σιγαση|σωπα|ησυχια|σκασε)/.test(t)) { say('Σίγαση.', true); setTimeout(() => { muted = true; }, 900); return; }
      if (/^(μιλα|ηχος|ομιλια|ξεσιγαση)/.test(t)) { muted = false; say('Επιστρέφω.'); return; }
      if (/ποσο μενει|αποσταση|ποσο απεχ|ποτε φτανουμε/.test(t)) { sayRemaining(); return; }
      if (/προσομοιωση/.test(t)) { if (route) startSim(); return; }
      if (/κεντραρ|που ειμαι/.test(t)) { recenter(); return; }
    }
    // Με το κουμπί (όχι συνεχής ακρόαση) ό,τι δεν είναι εντολή θεωρείται προορισμός
    if (!S.contListen && alts[0]) { $('q').value = alts[0]; searchAndRoute(alts[0], true); }
  }

  function sayRemaining() {
    if (!route) { say('Δεν υπάρχει διαδρομή.'); return; }
    const left = Math.max(0, route.total - sUser);
    const t = routeInfo.duration * left / route.total;
    say('Μένουν ' + (left >= 1000 ? (left / 1000).toFixed(1).replace('.', ',') + ' χιλιόμετρα' : Math.round(left) + ' μέτρα') +
      ', περίπου ' + Math.max(1, Math.round(t / 60)) + ' λεπτά.');
  }

  /* ---------- Αναζήτηση & δρομολόγηση ---------- */
  async function geocode(q) {
    const p = new URLSearchParams({ format: 'jsonv2', q, limit: '6', 'accept-language': 'el' });
    if (pos) p.set('viewbox', [pos.lon - 1.5, pos.lat + 1.5, pos.lon + 1.5, pos.lat - 1.5].join(','));
    const r = await fetch(NOMINATIM + '?' + p);
    if (!r.ok) throw new Error('αναζήτηση ' + r.status);
    return (await r.json()).map(x => ({ lat: +x.lat, lon: +x.lon, name: x.name || x.display_name.split(',')[0], full: x.display_name }));
  }

  async function searchAndRoute(q, byVoice) {
    try {
      toast('Αναζήτηση: ' + q);
      const res = await geocode(q);
      if (!res.length) { toast('Δεν βρέθηκε: ' + q); say('Δεν βρήκα ' + q); return; }
      if (byVoice) { setDestination(res[0], true); return; }
      $('results').innerHTML = res.map((r, i) => `<li data-i="${i}">${esc(r.name)}<small>${esc(r.full)}</small></li>`).join('');
      $('results').hidden = false;
      $('results').onclick = e => {
        const li = e.target.closest('li'); if (!li) return;
        $('results').hidden = true; setDestination(res[+li.dataset.i]);
      };
    } catch (e) { toast('Σφάλμα αναζήτησης (δίκτυο;)'); }
  }

  function setDestination(d, announce) {
    dest = d;
    $('q').value = d.name;
    if (destMarker) destMarker.remove();
    destMarker = L.circleMarker([d.lat, d.lon], { radius: 9, color: '#fff', weight: 3, fillColor: '#ff4b3a', fillOpacity: 1 }).addTo(map);
    computeRoute(announce);
  }

  async function fetchRoute(from, to, exclude) {
    const url = OSRM + `${from.lon},${from.lat};${to.lon},${to.lat}?overview=full&geometries=geojson&steps=true` + (exclude ? '&exclude=motorway' : '');
    const r = await fetch(url);
    const j = await r.json();
    if (j.code !== 'Ok') throw new Error(j.message || j.code);
    return j.routes[0];
  }

  async function computeRoute(announce, keepNav) {
    if (!dest) return;
    if (!pos) { toast('Περιμένω το στίγμα GPS…'); say('Περιμένω το στίγμα.'); return; }
    let r;
    try {
      try { r = await fetchRoute(pos, dest, S.avoidMotorway); }
      catch (e) { if (!S.avoidMotorway) throw e; r = await fetchRoute(pos, dest, false); toast('Δεν βρέθηκε διαδρομή χωρίς αυτοκινητόδρομο.'); }
    } catch (e) { toast('Αποτυχία δρομολόγησης: ' + e.message); say('Δεν βρήκα διαδρομή.'); return; }

    const coords = r.geometry.coordinates.map(c => [c[1], c[0]]);
    const steps = [];
    for (const leg of r.legs) for (const st of leg.steps) {
      const t = st.maneuver.type;
      if (t === 'depart' || t === 'arrive') continue;
      steps.push({ type: t, modifier: st.maneuver.modifier, exit: st.maneuver.exit, location: [st.maneuver.location[1], st.maneuver.location[0]] });
    }
    route = PaceNotes.build(coords, steps);
    routeInfo = { distance: r.distance, duration: r.duration };
    hint = null; sUser = 0; spoken = new Set(); offCount = 0;
    drawRoute(coords);
    renderList();
    ['goBtn', 'simBtn', 'listBtn'].forEach(id => { $(id).disabled = false; });
    updatePanel();
    const corners = route.notes.filter(n => n.kind === 'corner').length;
    if (!keepNav) {
      map.fitBounds(routeLine.getBounds(), { paddingTopLeft: [20, 80], paddingBottomRight: [20, 240] });
      $('stats').textContent = `${km(r.distance)} · ${mins(r.duration)} · ${corners} στροφές`;
    }
    if (announce) say(`Διαδρομή προς ${dest.name}, ${(r.distance / 1000).toFixed(1).replace('.', ',')} χιλιόμετρα, ${corners} στροφές. Πες ξεκίνα.`);
  }

  function drawRoute(coords) {
    if (routeLine) routeLine.remove();
    routeLine = L.polyline(coords, { color: '#ffd400', weight: 6, opacity: .9 }).addTo(map);
    noteLayer.clearLayers();
    for (const n of route.notes) {
      const c = n.kind === 'corner' ? GRADE_COLOR[n.grade] : '#ffffff';
      L.circleMarker([n.lat, n.lon], { radius: 6, color: '#111', weight: 2, fillColor: c, fillOpacity: 1 })
        .bindTooltip(n.short, { direction: 'top' }).addTo(noteLayer);
    }
  }

  function renderList() {
    $('noteList').innerHTML = route.notes.map((n, i) =>
      `<li data-i="${i}" class="${spoken.has(i) ? 'done' : ''}"><b>${km(n.sStart)}</b><span>${esc(n.text)}${n.linkText ? ', ' + esc(n.linkText) : ''}</span></li>`).join('');
  }

  /* ---------- Θέση ---------- */
  function onPosition(p) {
    const prev = pos;
    pos = p;
    if (p.heading == null && prev) {
      const d = hav(prev.lat, prev.lon, p.lat, p.lon);
      if (d > 3) p.heading = (Math.atan2((p.lon - prev.lon) * Math.cos(p.lat * Math.PI / 180), p.lat - prev.lat) * 180 / Math.PI + 360) % 360;
      else p.heading = prev.heading;
    }
    if (p.speed == null && prev && p.t && prev.t) p.speed = hav(prev.lat, prev.lon, p.lat, p.lon) / Math.max(0.5, (p.t - prev.t) / 1000);
    if (!map.hasLayer(meMarker)) { meMarker.addTo(map); if (!route) map.setView([p.lat, p.lon], 15); }
    meMarker.setLatLng([p.lat, p.lon]);
    const svg = meMarker.getElement() && meMarker.getElement().querySelector('svg');
    if (svg && p.heading != null) svg.style.transform = `rotate(${p.heading}deg)`;
    if (follow && navigating) map.setView([p.lat, p.lon], Math.max(map.getZoom(), 16), { animate: true });
    if (navigating && route) track(p);
  }

  if ('geolocation' in navigator) {
    navigator.geolocation.watchPosition(g => {
      if (simulating) return;
      lastFix = g;
      onPosition({ lat: g.coords.latitude, lon: g.coords.longitude, speed: g.coords.speed, heading: g.coords.heading, acc: g.coords.accuracy, t: g.timestamp });
    }, e => toast(e.code === 1 ? 'Δεν δόθηκε άδεια τοποθεσίας.' : 'GPS: ' + e.message),
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  } else toast('Η συσκευή δεν δίνει τοποθεσία.');

  /* ---------- Πλοήγηση ---------- */
  function track(p) {
    const loc = PaceNotes.locate(route, p.lat, p.lon, hint);
    if (loc.dist > 50 && !simulating) {
      if (++offCount >= 3 && Date.now() - lastReroute > 15000) {
        lastReroute = Date.now(); offCount = 0;
        say('Εκτός διαδρομής, νέα διαδρομή.', true);
        computeRoute(false, true);
      }
      return;
    }
    offCount = 0;
    // να μην «πηδάει» προς τα πίσω από θόρυβο GPS
    if (loc.s >= sUser - 30 || simulating) { hint = loc.idx; sUser = loc.s; }

    const speed = p.speed || 0;
    const lead = Math.max(60, speed * S.lead);
    for (let i = 0; i < route.notes.length; i++) {
      if (spoken.has(i)) continue;
      const n = route.notes[i];
      const ahead = n.sStart - sUser;
      if (ahead < -15) { spoken.add(i); continue; }
      if (ahead <= lead) {
        const co = PaceNotes.callout(route, i);
        co.used.forEach(j => spoken.add(j));
        lastCall = co.text;
        say(co.text);
        renderList();
      }
      break;
    }
    updatePanel(speed);
    if (route.total - sUser < 15) {
      setTimeout(() => { if (navigating) { stopNav(); say('Φτάσαμε.'); } }, 2500);
    }
  }

  function updatePanel(speed) {
    if (!route) return;
    const i = route.notes.findIndex(n => n.sEnd > sUser + 1);
    const n = route.notes[i];
    if (!n) { $('noteMain').textContent = 'Τέρμα'; $('noteDist').textContent = '0'; $('noteNext').textContent = ''; return; }
    const d = Math.max(0, n.sStart - sUser);
    $('noteDist').textContent = d < 1000 ? Math.round(d / 10) * 10 : (d / 1000).toFixed(1).replace('.', ',') + 'k';
    $('noteMain').textContent = n.short;
    $('noteMain').style.color = n.kind === 'corner' ? GRADE_COLOR[n.grade] : '';
    const nx = route.notes[i + 1];
    $('noteNext').textContent = (n.linkText ? n.linkText + ' → ' : '') + (nx ? nx.short : '');
    if (navigating) {
      const left = route.total - sUser;
      $('stats').textContent = `${km(left)} · ${mins(routeInfo.duration * left / route.total)}` + (speed != null ? ` · ${Math.round(speed * 3.6)} km/h` : '');
    }
  }

  async function keepAwake() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
  }
  document.addEventListener('visibilitychange', () => { if (navigating && document.visibilityState === 'visible') keepAwake(); });

  function startNav() {
    if (!route) return;
    navigating = true; follow = true;
    spoken = new Set(); hint = null; lastCall = '';
    if (pos) { const l = PaceNotes.locate(route, pos.lat, pos.lon, null); sUser = l.dist < 50 ? l.s : 0; }
    // αγνόησε σημειώσεις που ήδη πέρασαν
    route.notes.forEach((n, i) => { if (n.sStart < sUser - 15) spoken.add(i); });
    $('goBtn').textContent = 'Στοπ'; $('goBtn').classList.add('stop'); $('goBtn').classList.remove('primary');
    keepAwake();
    say('Πάμε.', true);
    if (pos) track(pos);
  }

  function stopNav() {
    navigating = false;
    stopSim();
    $('goBtn').textContent = 'Εκκίνηση'; $('goBtn').classList.remove('stop'); $('goBtn').classList.add('primary');
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  }

  /* ---------- Προσομοίωση (για δοκιμή χωρίς οδήγηση) ---------- */
  function pointAt(s) {
    const pts = route.pts, i = Math.min(pts.length - 2, Math.floor(s / route.step));
    const a = pts[i], b = pts[i + 1], f = Math.min(1, Math.max(0, (s - a.s) / ((b.s - a.s) || 1)));
    const h = (Math.atan2(b.x - a.x, b.y - a.y) * 180 / Math.PI + 360) % 360;
    return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, heading: h };
  }
  function startSim() {
    if (!route) return;
    stopSim();
    simulating = true; simS = 0; simV = 0; sUser = 0; hint = 0;
    $('simBtn').textContent = 'Τέλος sim';
    if (!navigating) { pos = Object.assign(pointAt(0), { speed: 0 }); startNav(); }
    let last = performance.now();
    simTimer = setInterval(() => {
      const now = performance.now(), dt = (now - last) / 1000; last = now;
      let target = S.simSpeed / 3.6;
      for (const n of route.notes) {
        if (n.kind === 'finish') continue;
        const lim = (n.kind === 'corner' ? GRADE_SPEED[n.grade] : 30) / 3.6;
        const dist = n.sStart - simS;
        if (simS >= n.sStart - 5 && simS <= n.sEnd) target = Math.min(target, lim);
        else if (dist > 0 && dist < 400) target = Math.min(target, Math.sqrt(lim * lim + 2 * 4 * dist)); // φρενάρισμα 4 m/s²
      }
      simV += Math.max(-6 * dt, Math.min(3 * dt, target - simV));
      simS = Math.min(route.total, simS + simV * dt);
      onPosition(Object.assign(pointAt(simS), { speed: simV, t: Date.now() }));
      if (simS >= route.total) stopSim();
    }, 200);
  }
  function stopSim() {
    if (simTimer) clearInterval(simTimer);
    simTimer = null; simulating = false;
    $('simBtn').textContent = 'Προσομ.';
  }

  function recenter() { follow = true; if (pos) map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 16)); }

  /* ---------- UI ---------- */
  $('searchForm').addEventListener('submit', e => { e.preventDefault(); const q = $('q').value.trim(); if (q) searchAndRoute(q, false); });
  $('q').addEventListener('focus', () => { if ($('results').children.length) $('results').hidden = false; });
  map.on('click', () => { $('results').hidden = true; });
  $('micBtn').addEventListener('click', () => {
    if ($('micBtn').classList.contains('on')) stopListen(); else startListen();
  });
  $('goBtn').addEventListener('click', () => navigating ? stopNav() : startNav());
  $('simBtn').addEventListener('click', () => simulating ? stopSim() : startSim());
  $('recenter').addEventListener('click', recenter);
  $('listBtn').addEventListener('click', () => { renderList(); $('listDlg').showModal(); });
  $('setBtn').addEventListener('click', () => $('setDlg').showModal());
  document.querySelectorAll('dialog .close').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
  $('noteList').addEventListener('click', e => {
    const li = e.target.closest('li'); if (!li) return;
    say(PaceNotes.callout(route, +li.dataset.i).text, true);
  });
  $('readAll').addEventListener('click', () => {
    speechSynthesis.cancel();
    let i = 0;
    while (i < route.notes.length) { const co = PaceNotes.callout(route, i); say(co.text); i = co.used[co.used.length - 1] + 1; }
  });

  function setLead(v) { S.lead = Math.max(3, Math.min(12, v)); $('lead').value = S.lead; $('leadV').textContent = S.lead; save(); }
  function bindRange(id, key, out, fmt) {
    const el = $(id); el.value = S[key]; $(out).textContent = fmt(S[key]);
    el.addEventListener('input', () => { S[key] = +el.value; $(out).textContent = fmt(S[key]); save(); });
  }
  bindRange('lead', 'lead', 'leadV', v => v);
  bindRange('rate', 'rate', 'rateV', v => v.toFixed(2));
  bindRange('simSpeed', 'simSpeed', 'simV', v => v);
  $('contListen').checked = S.contListen;
  $('contListen').addEventListener('change', e => { S.contListen = e.target.checked; save(); stopListen(); });
  $('avoidMotorway').checked = S.avoidMotorway;
  $('avoidMotorway').addEventListener('change', e => { S.avoidMotorway = e.target.checked; save(); if (dest && !navigating) computeRoute(false); });
  $('voice').addEventListener('change', e => { S.voiceURI = e.target.value; save(); say('Δεξιά τέσσερα, εκατό, αριστερά δύο κλείνει.', true); });

  // για αυτοματοποιημένο έλεγχο
  window.__rally = { get route() { return route; }, get spoken() { return spoken; }, setDestination, handleCommand, onPosition, startSim };
}
