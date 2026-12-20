/*
 * PaceNotes: μετατρέπει τη γεωμετρία μιας διαδρομής σε σημειώσεις συνοδηγού (ράλι).
 *
 * Κλίμακα βαθμών (όπως στο WRC: όσο μικρότερος ο αριθμός, τόσο πιο κλειστή η στροφή):
 *   φουρκέτα, 1 (πολύ κλειστή) ... 6 (σχεδόν ίσια, γρήγορη)
 * Ο βαθμός βγαίνει από την ελάχιστη ακτίνα καμπυλότητας και διορθώνεται
 * με βάση τη συνολική γωνία (μια μικρή γωνία «κόβεται» και είναι πιο γρήγορη).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PaceNotes = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const R = 6371000, D2R = Math.PI / 180;

  const DEFAULTS = {
    step: 5,            // m, απόσταση δειγματοληψίας
    window: 2,          // δείγματα εκατέρωθεν για τον υπολογισμό καμπυλότητας
    maxRadius: 250,     // m, πάνω από αυτό θεωρείται ευθεία
    minAngle: 18,       // μοίρες, κάτω από αυτό δεν αναφέρεται
    mergeGap: 15,       // m, ενώνει κομμάτια της ίδιας στροφής
    // όρια ακτίνας (m) για κάθε βαθμό
    grades: [[20, 1], [35, 2], [55, 3], [85, 4], [130, 5], [250, 6]]
  };

  const GRADE_WORD = { 1: 'ένα', 2: 'δύο', 3: 'τρία', 4: 'τέσσερα', 5: 'πέντε', 6: 'έξι' };
  const DIST_WORD = {
    30: 'τριάντα', 50: 'πενήντα', 70: 'εβδομήντα', 100: 'εκατό', 150: 'εκατόν πενήντα',
    200: 'διακόσια', 250: 'διακόσια πενήντα', 300: 'τριακόσια', 400: 'τετρακόσια', 500: 'πεντακόσια'
  };
  const DISTS = [30, 50, 70, 100, 150, 200, 250, 300, 400, 500];
  const ORDINAL = ['πρώτη', 'δεύτερη', 'τρίτη', 'τέταρτη', 'πέμπτη', 'έκτη', 'έβδομη', 'όγδοη'];
  const DIR_WORD = { L: 'αριστερά', R: 'δεξιά' };

  function wrap(a) {
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a <= -Math.PI) a += 2 * Math.PI;
    return a;
  }

  function projection(lat0) {
    const c = Math.cos(lat0 * D2R);
    return {
      fwd: (lat, lon) => [lon * D2R * R * c, lat * D2R * R],
      inv: (x, y) => [y / R / D2R, x / (R * c) / D2R]
    };
  }

  /* coords: [[lat, lon], ...]  ->  ισαπέχοντα σημεία {x, y, s, lat, lon} */
  function resample(coords, step) {
    const P = projection(coords[0][0]);
    const xy = coords.map(c => P.fwd(c[0], c[1]));
    const pts = [{ x: xy[0][0], y: xy[0][1], s: 0 }];
    let need = step, s = 0;
    for (let i = 0; i < xy.length - 1; i++) {
      const [x1, y1] = xy[i], [x2, y2] = xy[i + 1];
      const L = Math.hypot(x2 - x1, y2 - y1);
      if (!L) continue;
      let t = 0;
      while (L - t >= need) {
        t += need; s += need;
        pts.push({ x: x1 + (x2 - x1) * t / L, y: y1 + (y2 - y1) * t / L, s });
        need = step;
      }
      need -= L - t; s += L - t;
    }
    const last = xy[xy.length - 1];
    if (step - need > 0.5) pts.push({ x: last[0], y: last[1], s });
    for (const p of pts) { const ll = P.inv(p.x, p.y); p.lat = ll[0]; p.lon = ll[1]; }
    return { pts, proj: P, total: s };
  }

  /* συνεχής (unwrapped) κατεύθυνση και προσημασμένη καμπυλότητα (θετικό = δεξιά) */
  function curvature(pts, step, w) {
    const n = pts.length, H = new Array(n), k = new Array(n);
    let prev = null;
    for (let i = 0; i < n; i++) {
      const a = pts[Math.min(i, n - 2)], b = pts[Math.min(i + 1, n - 1)];
      const h = Math.atan2(b.x - a.x, b.y - a.y);
      H[i] = prev === null ? h : H[i - 1] + wrap(h - prev);
      prev = h;
    }
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - w), b = Math.min(n - 1, i + w);
      k[i] = b > a ? (H[b] - H[a]) / ((b - a) * step) : 0;
    }
    const ks = k.map((v, i) => (k[Math.max(0, i - 1)] + v + k[Math.min(n - 1, i + 1)]) / 3);
    return { H, k: ks };
  }

  function gradeFor(radius, angle, o) {
    let g = null;
    for (const [r, gr] of o.grades) if (radius < r) { g = gr; break; }
    if (g === null) return null;
    if (angle < 30) g += 2; else if (angle < 50) g += 1;
    return g > 6 ? null : g;
  }

  function roundDist(d) {
    if (d < 20) return 'into';
    if (d > 550) return null;
    let best = DISTS[0];
    for (const v of DISTS) if (Math.abs(v - d) < Math.abs(best - d)) best = v;
    return best;
  }

  function nearestIdx(pts, x, y, from, to) {
    let bi = from, bd = Infinity;
    for (let i = Math.max(0, from); i <= Math.min(pts.length - 1, to); i++) {
      const d = (pts[i].x - x) ** 2 + (pts[i].y - y) ** 2;
      if (d < bd) { bd = d; bi = i; }
    }
    return { idx: bi, dist: Math.sqrt(bd) };
  }

  /* Φράση για μία σημείωση (χωρίς τη σύνδεση με την επόμενη) */
  function phrase(n) {
    if (n.kind === 'roundabout') return 'Κυκλικός κόμβος, ' + (ORDINAL[n.exit - 1] || n.exit) + ' έξοδος';
    if (n.kind === 'keep') return 'Κράτα ' + DIR_WORD[n.dir];
    if (n.kind === 'finish') return 'Τερματισμός';
    const parts = [];
    if (n.caution) parts.push('Προσοχή,');
    if (n.junction) parts.push('στη διασταύρωση');
    if (n.grade === 'H') parts.push('φουρκέτα', DIR_WORD[n.dir]);
    else if (n.grade === 'SQ') parts.push('τετράγωνη', DIR_WORD[n.dir]);
    else parts.push(DIR_WORD[n.dir], GRADE_WORD[n.grade]);
    for (const m of n.mods) parts.push(m);
    const t = parts.join(' ');
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  function linkWord(link) {
    if (link === 'into') return 'και';
    if (typeof link === 'number') return DIST_WORD[link];
    return '';
  }

  /* Σύντομη μορφή για την οθόνη, π.χ. "Δ4 μακριά" */
  function short(n) {
    if (n.kind === 'roundabout') return 'Κύκλος ' + n.exit + 'η';
    if (n.kind === 'keep') return 'Κράτα ' + (n.dir === 'L' ? 'Α' : 'Δ');
    if (n.kind === 'finish') return 'Τέρμα';
    const d = n.dir === 'L' ? 'Α' : 'Δ';
    const g = n.grade === 'H' ? 'Φουρκ.' : n.grade === 'SQ' ? 'Τετρ.' : n.grade;
    return (n.caution ? '! ' : '') + d + g + (n.mods.length ? ' ' + n.mods.join(' ') : '');
  }

  /*
   * build(coords, steps, opts)
   *   coords: [[lat, lon], ...] γεωμετρία διαδρομής
   *   steps:  προαιρετικά βήματα πλοήγησης OSRM {type, modifier, exit, location:[lat,lon]}
   */
  function build(coords, steps, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const { pts, proj, total } = resample(coords, o.step);
    const n = pts.length;
    const { H, k } = curvature(pts, o.step, o.window);
    const kT = 1 / o.maxRadius;

    // 1. Τμήματα με καμπυλότητα πάνω από το όριο, ίδιου προσήμου
    let segs = [];
    let cur = null;
    for (let i = 0; i < n; i++) {
      const sg = Math.abs(k[i]) > kT ? Math.sign(k[i]) : 0;
      if (sg && cur && cur.sign === sg) cur.b = i;
      else {
        if (cur) segs.push(cur);
        cur = sg ? { a: i, b: i, sign: sg } : null;
      }
    }
    if (cur) segs.push(cur);

    // 2. Ένωση κοντινών κομματιών της ίδιας φοράς
    const merged = [];
    for (const sg of segs) {
      const p = merged[merged.length - 1];
      if (p && p.sign === sg.sign && (sg.a - p.b) * o.step < o.mergeGap) p.b = sg.b;
      else merged.push(Object.assign({}, sg));
    }

    // 3. Ζώνες κυκλικών κόμβων (εκεί δεν θέλουμε σημειώσεις καμπυλότητας)
    const stepIdx = (steps || []).map(st => {
      const [x, y] = proj.fwd(st.location[0], st.location[1]);
      return Object.assign({}, st, nearestIdx(pts, x, y, 0, n - 1));
    });
    const special = [];
    const rbZones = [];
    stepIdx.forEach((st, si) => {
      const isRb = /roundabout|rotary/.test(st.type) && st.type !== 'exit roundabout' && st.type !== 'exit rotary';
      if (isRb) {
        const nxt = stepIdx[si + 1];
        const endIdx = nxt ? nxt.idx : Math.min(n - 1, st.idx + 12);
        rbZones.push([st.idx - 3, endIdx + 3]);
        special.push({ kind: 'roundabout', exit: st.exit || 1, a: st.idx, b: endIdx });
      }
    });
    const inRb = (a, b) => rbZones.some(([za, zb]) => a <= zb && b >= za);

    // 4. Χαρακτηρισμός κάθε στροφής
    const corners = [];
    for (const sg of merged) {
      if (inRb(sg.a, sg.b)) continue;
      const angle = Math.abs(H[sg.b] - H[sg.a]) / D2R;
      if (angle < o.minAngle) continue;
      let maxK = 0;
      for (let i = sg.a; i <= sg.b; i++) maxK = Math.max(maxK, Math.abs(k[i]));
      const minR = 1 / maxK;
      const len = (sg.b - sg.a) * o.step;
      let grade;
      if (angle >= 135 && minR <= 30) grade = 'H';
      else if (angle >= 70 && angle <= 115 && minR < 15) grade = 'SQ';
      else grade = gradeFor(minR, angle, o);
      if (grade === null) continue;

      const mods = [];
      if (typeof grade === 'number') {
        if ((angle >= 100 && grade >= 3 && len > 60) || len >= 120) mods.push('μακριά');
        if (len > 30) {
          const third = Math.max(1, Math.floor((sg.b - sg.a) / 3));
          let k1 = 0, k3 = 0;
          for (let i = sg.a; i < sg.a + third; i++) k1 = Math.max(k1, Math.abs(k[i]));
          for (let i = sg.b - third + 1; i <= sg.b; i++) k3 = Math.max(k3, Math.abs(k[i]));
          if (k3 > k1 * 1.4) mods.push('κλείνει');
          else if (k1 > k3 * 1.4) mods.push('ανοίγει');
        }
      }
      corners.push({
        kind: 'corner', a: sg.a, b: sg.b, dir: sg.sign > 0 ? 'R' : 'L',
        grade, angle: Math.round(angle), minR: Math.round(minR), mods, junction: false, caution: false
      });
    }

    // 5. Βήματα πλοήγησης: διασταυρώσεις και διχάλες
    for (const st of stepIdx) {
      if (!/turn|end of road|fork|on ramp|off ramp|merge/.test(st.type)) continue;
      const near = corners.find(c => st.idx >= c.a - 4 && st.idx <= c.b + 4);
      const dir = /left/.test(st.modifier || '') ? 'L' : /right/.test(st.modifier || '') ? 'R' : null;
      if (near) { if (/turn|end of road/.test(st.type)) near.junction = true; }
      else if (dir) special.push({ kind: 'keep', dir, a: st.idx, b: st.idx });
    }

    // 6. Ταξινόμηση, τερματισμός, συνδέσεις, «Προσοχή»
    const notes = corners.concat(special).sort((p, q) => p.a - q.a);
    notes.push({ kind: 'finish', a: n - 1, b: n - 1 });
    for (const nt of notes) {
      nt.sStart = pts[nt.a].s;
      nt.sEnd = pts[nt.b].s;
      nt.lat = pts[nt.a].lat; nt.lon = pts[nt.a].lon;
      nt.mods = nt.mods || [];
    }
    let prevEnd = 0;
    notes.forEach((nt, i) => {
      const straight = nt.sStart - prevEnd;
      if (nt.kind === 'corner' && (nt.grade === 'H' || nt.grade === 'SQ' || nt.grade <= 2) && straight > 250) nt.caution = true;
      prevEnd = nt.sEnd;
      const nx = notes[i + 1];
      nt.link = nx ? roundDist(nx.sStart - nt.sEnd) : null;
      nt.id = i;
    });
    notes.forEach(nt => {
      nt.text = phrase(nt);
      nt.short = short(nt);
      nt.linkText = linkWord(nt.link);
    });
    return { pts, proj, total, notes, step: o.step };
  }

  /* Εκφώνηση μίας σημείωσης μαζί με όσες ακολουθούν «κολλητά» (και ...) */
  function callout(route, i, maxChain) {
    const out = [];
    let j = i;
    const used = [];
    while (j < route.notes.length && used.length < (maxChain || 3)) {
      const nt = route.notes[j];
      used.push(j);
      out.push(nt.text);
      if (nt.link === 'into' && j + 1 < route.notes.length) { out.push('και'); j++; continue; }
      if (nt.linkText) out.push(nt.linkText);
      break;
    }
    return { text: out.join(', ').replace(/, και, /g, ', και ').toLowerCase().replace(/^./, c => c.toUpperCase()), used };
  }

  /* Θέση χρήστη πάνω στη διαδρομή */
  function locate(route, lat, lon, hint) {
    const [x, y] = route.proj.fwd(lat, lon);
    const pts = route.pts;
    let r = hint != null ? nearestIdx(pts, x, y, hint - 20, hint + 300) : null;
    if (!r || r.dist > 40) r = nearestIdx(pts, x, y, 0, pts.length - 1);
    return { idx: r.idx, s: pts[r.idx].s, dist: r.dist };
  }

  return { build, callout, locate, resample, roundDist, DEFAULTS };
});
