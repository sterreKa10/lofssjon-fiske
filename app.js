/* Lofssjön fiske – privat PWA. Djup i kartan gäller vid övre dämningsgränsen (DG). */
'use strict';
{
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (n, d = 1) => (Math.round(n * 10 ** d) / 10 ** d).toLocaleString('sv-SE', {minimumFractionDigits: d, maximumFractionDigits: d});
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
const dayOf = iso => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
const when = iso => new Date(iso).toLocaleString('sv-SE', {dateStyle: 'medium', timeStyle: 'short'});
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- IndexedDB ---------- */
let dbp;
function db() {
  return dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('lofssjon', 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('items', {keyPath: 'id'}); d.createObjectStore('kv'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode), s = t.objectStore(store); let out;
    Promise.resolve(fn(s)).then(v => out = v);
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const kvGet = k => tx('kv', 'readonly', s => req(s.get(k)));
const kvSet = (k, v) => tx('kv', 'readwrite', s => { s.put(v, k); });
const allItems = () => tx('items', 'readonly', s => req(s.getAll()));
const putItem = it => tx('items', 'readwrite', s => { s.put(it); });
const delItem = id => tx('items', 'readwrite', s => { s.delete(id); });

/* ---------- State ---------- */
const S = {map: null, depth: null, meta: null, levels: {}, level: null, levelDay: null, items: [],
  pos: null, follow: false, showDepth: true, showMarks: true, showLines: true, showIso: false, showPhoto: false, photoOpacity: .6, layers: {}, markers: {}};

/* ---------- Unlock / decrypt ---------- */
async function decrypt(buf, code) {
  const u = new Uint8Array(buf);
  if (new TextDecoder().decode(u.slice(0, 5)) !== 'LOFS1') throw new Error('Fel filformat');
  const salt = u.slice(5, 21), iv = u.slice(21, 33), it = new DataView(buf, 33, 4).getUint32(0), ct = u.slice(37);
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(code.trim().toLowerCase()), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({name: 'PBKDF2', salt, iterations: it, hash: 'SHA-256'}, base, {name: 'AES-GCM', length: 256}, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv}, key, ct);
  return JSON.parse(new TextDecoder().decode(plain));
}
function askUnlock() {
  return new Promise(resolve => {
    $('unlock').hidden = false;
    $('unlockForm').addEventListener('submit', async e => {
      e.preventDefault(); $('unlockErr').textContent = 'Låser upp…';
      try {
        const buf = await (await fetch('karta.bin', {cache: 'no-cache'})).arrayBuffer();
        const data = await decrypt(buf, $('code').value);
        await kvSet('mapdata', data);
        $('unlock').hidden = true; resolve(data);
      } catch (err) {
        $('unlockErr').textContent = err && err.name === 'OperationError' ? 'Fel kod. Försök igen.' : 'Kunde inte läsa kartan: ' + (err.message || err);
      }
    });
  });
}

/* ---------- Depth model ---------- */
function loadDepth(data) {
  const bin = atob(data.depthB64), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  S.depth = new Int16Array(u8.buffer); S.meta = data.depth;
}
// depth in metres at DG, or null outside mapped area
function depthAtDG(lat, lng) {
  const m = S.meta; if (!m) return null;
  const fy = (m.lat1 - lat) / m.dlat, fx = (lng - m.lon0) / m.dlon;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  if (x0 < 0 || y0 < 0 || x0 >= m.nx - 1 || y0 >= m.ny - 1) return null;
  const g = (x, y) => S.depth[y * m.nx + x];
  const v = [g(x0, y0), g(x0 + 1, y0), g(x0, y0 + 1), g(x0 + 1, y0 + 1)];
  const tx = fx - x0, ty = fy - y0, w = [(1-tx)*(1-ty), tx*(1-ty), (1-tx)*ty, tx*ty];
  let s = 0, ws = 0; v.forEach((d, i) => { if (d >= 0) { s += d * w[i]; ws += w[i]; } });
  if (ws < .25) return null;
  return s / ws / 10;
}
const actual = dg => dg == null ? null : dg - (S.level ?? 0);
const BANDS = [[0,1,'#f4fbff'],[1,2,'#d9f0fb'],[2,3,'#bde4f7'],[3,4,'#a1d7f2'],[4,5,'#87cbee'],[5,6,'#6ebde8'],[6,8,'#55aade'],[8,10,'#3a8fcd'],[10,15,'#2a73b8'],[15,20,'#225a9e'],[20,30,'#1c4382'],[30,99,'#152f63']];
const DRY = '#d8bf86';
const hex = h => [1,3,5].map(i => parseInt(h.slice(i, i + 2), 16));
function renderDepth() {
  const m = S.meta; if (!m) return;
  const c = document.createElement('canvas'); c.width = m.nx; c.height = m.ny;
  const ctx = c.getContext('2d'), img = ctx.createImageData(m.nx, m.ny), px = img.data;
  const L = S.level ?? 0, bands = BANDS.map(([a, b, h]) => [a, b, hex(h)]), dry = hex(DRY);
  for (let i = 0; i < S.depth.length; i++) {
    const v = S.depth[i]; if (v < 0) continue;
    const d = v / 10 - L, o = i * 4;
    let col = dry, a = 235;
    if (d > 0) { col = bands.find(b => d < b[1])?.[2] || bands[bands.length - 1][2]; a = 225; }
    px[o] = col[0]; px[o+1] = col[1]; px[o+2] = col[2]; px[o+3] = a;
  }
  ctx.putImageData(img, 0, 0);
  const url = c.toDataURL();
  if (S.layers.depth) S.layers.depth.setUrl(url);
  else S.layers.depth = L_.imageOverlay(url, m.bounds, {opacity: .85, interactive: false, className: 'depthimg'});
  if (S.showDepth && !S.map.hasLayer(S.layers.depth)) S.layers.depth.addTo(S.map);
  renderLegend(); renderMarks();
}
function renderLegend() {
  const L = S.level ?? 0;
  $('legend').hidden = !S.showDepth;
  $('legend').innerHTML = '<div class="r"><b>Djup nu</b></div>' + BANDS.map(([a, b, h]) =>
    `<div class="r"><i style="background:${h}"></i>${b > 90 ? a + '+ m' : a + '–' + b + ' m'}</div>`).join('') +
    (L > 0 ? `<div class="r"><i style="background:${DRY}"></i>Torrlagt</div>` : '');
}


/* ---------- Depth contours + numbers (like the paper map, adjusted for today's level) ---------- */
const ISO = [1, 2, 3, 5, 7, 10, 15, 20, 25, 30, 40];
function contours(level) {
  const m = S.meta, z = S.depth, nx = m.nx, segs = [];
  const ll = (x, y) => [m.lat1 - y * m.dlat, m.lon0 + x * m.dlon];
  for (const t0 of ISO) {
    const t = (t0 + level) * 10; // threshold in map decimetres
    for (let y = 0; y < m.ny - 1; y++) for (let x = 0; x < nx - 1; x++) {
      const a = z[y*nx+x], b = z[y*nx+x+1], c = z[(y+1)*nx+x+1], d = z[(y+1)*nx+x];
      if (a < 0 || b < 0 || c < 0 || d < 0) continue;
      const idx = (a > t) | (b > t) << 1 | (c > t) << 2 | (d > t) << 3;
      if (idx === 0 || idx === 15) continue;
      const e = [ // edge crossing points: top, right, bottom, left
        () => ll(x + (t - a) / (b - a), y), () => ll(x + 1, y + (t - b) / (c - b)),
        () => ll(x + (t - d) / (c - d), y + 1), () => ll(x, y + (t - a) / (d - a))];
      const P = {1:[[3,0]],2:[[0,1]],3:[[3,1]],4:[[1,2]],5:[[3,0],[1,2]],6:[[0,2]],7:[[3,2]],8:[[2,3]],9:[[0,2]],10:[[0,1],[2,3]],11:[[1,2]],12:[[1,3]],13:[[0,1]],14:[[0,3]]}[idx];
      for (const [i, j] of P) segs.push([e[i](), e[j]()]);
    }
  }
  return segs;
}
function renderMarks() {
  if (S.layers.iso) S.layers.iso.remove();
  if (S.layers.nums) S.layers.nums.remove();
  if (!S.meta) return;
  if (!S.showMarks && !S.showIso) return;
  const L = S.level ?? 0;
  if (S.showIso) S.layers.iso = L_.polyline(contours(L), {color: '#24485e', weight: 1, opacity: .55, interactive: false, renderer: S.canvas}).addTo(S.map);
  if (S.showMarks) S.layers.nums = L_.layerGroup((S.labels || []).map(([lat, lng, d]) => {
    const v = d - L, txt = v <= 0 ? 'torrt' : fmt(v, v < 10 ? 1 : 0).replace(',0', '');
    return L_.marker([lat, lng], {interactive: false, icon: L_.divIcon({className: 'num' + (v <= 0 ? ' dry' : ''), html: `<span>${esc(txt)}</span>`, iconSize: null})});
  })).addTo(S.map);
}

/* ---------- Water level ---------- */
async function loadLevels() {
  S.levels = (await kvGet('levels')) || {};
  S.levelSrc = (await kvGet('levelSrc')) || {};
  S.auto = (await kvGet('auto')) || null;
  const t = today();
  if (S.levels[t] != null) { S.level = S.levels[t]; S.levelDay = t; }
  else {
    const last = Object.keys(S.levels).sort().pop();
    S.level = last ? S.levels[last] : 0; S.levelDay = last || null;
  }
  showLevel();
}
const shortDate = d => new Date(d + 'T12:00').toLocaleDateString('sv-SE', {day: 'numeric', month: 'short'});
function showLevel() {
  const isToday = S.levelDay === today(), src = S.levelSrc?.[S.levelDay];
  $('levelTxt').textContent = (S.level > 0 ? '−' : '') + fmt(S.level, Math.round(S.level * 100) % 10 ? 2 : 1) + ' m' + (isToday ? '' : ' ?');
  $('levelChip').classList.toggle('warn', !isToday);
  $('levelChip').querySelector('.lbl').textContent = !isToday ? 'Ange dagens vattenstånd'
    : src === 'auto' ? 'Under DG · VattenData ' + (S.auto ? shortDate(S.auto.date) : '')
    : src === 'measure' ? 'Under DG · uppmätt' : 'Under DG · eget värde';
}
async function setLevel(v, src = 'manual') {
  S.level = Math.max(0, Math.min(10, v)); S.levelDay = today();
  S.levels[today()] = S.level; S.levelSrc[today()] = src;
  await kvSet('levels', S.levels); await kvSet('levelSrc', S.levelSrc);
  showLevel(); renderDepth(); updateHere();
}
// Hämtar senaste nivå (m ö.h.) som GitHub-jobbet sparar från VattenData.
async function loadAuto() {
  try {
    const j = await (await fetch('vattenstand.json', {cache: 'no-cache'})).json();
    const date = Object.keys(j.data).sort().pop(), moh = j.data[date];
    S.auto = {date, moh, dg: j.dg, level: Math.max(0, Math.round((j.dg - moh) * 100) / 100)};
    await kvSet('auto', S.auto);
  } catch (e) { /* offline: använd senast sparade */ }
  const t = today(), src = S.levelSrc[t];
  if (S.auto && src !== 'manual' && src !== 'measure' && (S.levels[t] !== S.auto.level || src !== 'auto')) {
    await setLevel(S.auto.level, 'auto');
  }
}
function levelSheet() {
  const v = S.level ?? 0;
  openSheet(`<h2>Dagens vattenstånd</h2>
    <p class="muted">Kartans djup gäller när sjön är full (övre dämningsgränsen, DG). Ange hur många meter under DG vattnet står idag. Sjön regleras ungefär 7 m.</p>
    <div class="big" id="lvBig">${v > 0 ? '−' + fmt(v) + ' m' : 'Full sjö (0 m)'}</div>
    <input type="range" id="lvRange" min="0" max="8" step="0.1" value="${v}" aria-label="Meter under DG">
    <div class="row"><div><label for="lvNum">Meter under DG</label><input id="lvNum" type="number" inputmode="decimal" min="0" max="10" step="0.05" value="${v}"></div></div>
    <p class="muted">Exempel: står vattnet 2,5 m under DG blir en plats med 6 m på kartan ca 3,5 m djup idag. Grunda partier som hamnar över vattnet visas som torrlagda.</p>
    <div class="btns"><button class="ghost" id="lvCancel" type="button">Avbryt</button><button class="primary" id="lvSave" type="button">Spara för idag</button></div>
    <div class="btns"><button class="ghost" id="lvMeasure" type="button">Räkna fram från uppmätt djup där jag är</button></div>
    ${S.auto ? `<p class="muted">VattenData ${esc(shortDate(S.auto.date))}: ${fmt(S.auto.moh, 2)} m ö.h. = ${fmt(S.auto.level, 2)} m under DG (${fmt(S.auto.dg, 2)}). Hämtas automatiskt flera gånger per dag.</p>
    <div class="btns"><button class="ghost" id="lvAuto" type="button">Använd VattenData automatiskt</button></div>` : ''}`);
  $('lvAuto')?.addEventListener('click', async () => { delete S.levelSrc[today()]; await kvSet('levelSrc', S.levelSrc); await setLevel(S.auto.level, 'auto'); closeSheet(); toast('Vattenstånd från VattenData'); });
  $('lvMeasure').addEventListener('click', () => measureSheet());
  const sync = x => { $('lvBig').textContent = +x > 0 ? '−' + fmt(+x) + ' m' : 'Full sjö (0 m)'; };
  $('lvRange').addEventListener('input', e => { $('lvNum').value = e.target.value; sync(e.target.value); });
  $('lvNum').addEventListener('input', e => { const n = parseFloat(String(e.target.value).replace(',', '.')); if (!isNaN(n)) { $('lvRange').value = n; sync(n); } });
  $('lvCancel').addEventListener('click', closeSheet);
  $('lvSave').addEventListener('click', async () => {
    const n = parseFloat(String($('lvNum').value).replace(',', '.'));
    if (isNaN(n)) return;
    await setLevel(n); closeSheet(); toast('Vattenstånd sparat för idag');
  });
}

/* ---------- Sheet / toast ---------- */
function openSheet(html) { $('sheetBody').innerHTML = html; $('sheet').hidden = false; $('scrim').hidden = false; }
function closeSheet() { $('sheet').hidden = true; $('scrim').hidden = true; $('sheetBody').innerHTML = ''; }
let tt; function toast(t) { const e = $('toast'); e.textContent = t; e.classList.add('show'); clearTimeout(tt); tt = setTimeout(() => e.classList.remove('show'), 2600); }
function confirmSheet(text, okLabel) {
  return new Promise(res => {
    openSheet(`<h2>${esc(text)}</h2><div class="btns"><button class="ghost" id="cNo" type="button">Avbryt</button><button class="danger" id="cYes" type="button">${esc(okLabel)}</button></div>`);
    $('cNo').addEventListener('click', () => { closeSheet(); res(false); });
    $('cYes').addEventListener('click', () => { closeSheet(); res(true); });
  });
}

/* ---------- GPS ---------- */
function startGps() {
  if (!('geolocation' in navigator)) { $('hereTxt').textContent = 'GPS saknas'; return; }
  navigator.geolocation.watchPosition(p => {
    S.pos = {lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, t: p.timestamp};
    const ll = [S.pos.lat, S.pos.lng];
    if (!S.layers.me) {
      S.layers.acc = L_.circle(ll, {radius: S.pos.acc, color: '#1a73e8', weight: 1, fillOpacity: .12, interactive: false}).addTo(S.map);
      S.layers.me = L_.marker(ll, {icon: L_.divIcon({className: '', html: '<div class="me"></div>', iconSize: [18, 18]}), interactive: false, zIndexOffset: 1000}).addTo(S.map);
    } else { S.layers.me.setLatLng(ll); S.layers.acc.setLatLng(ll).setRadius(S.pos.acc); }
    if (S.follow) S.map.panTo(ll);
    updateHere();
  }, e => {
    $('hereTxt').textContent = e.code === 1 ? 'GPS nekad' : 'Söker GPS…';
  }, {enableHighAccuracy: true, maximumAge: 2000, timeout: 30000});
}
function updateHere() {
  if (!S.pos) return;
  const d = actual(depthAtDG(S.pos.lat, S.pos.lng));
  $('hereTxt').textContent = d == null ? 'utanför kartan' : d <= 0 ? 'torrlagt' : fmt(d) + ' m';
}

/* ---------- Items (spots + catches) ---------- */
const COLORS = ['#e5303b', '#ff9f1c', '#2ec4b6', '#8e44ad', '#1769c9', '#222'];
const SPECIES = ['Öring', 'Röding', 'Harr', 'Sik', 'Abborre', 'Gädda', 'Lake', 'Annan'];
const ICON_FISH = '<svg viewBox="0 0 24 24"><path d="M2 12s3.5-5 9.5-5c4 0 6.5 2.3 7.8 3.8L22 8v8l-2.7-2.8C18 14.7 15.5 17 11.5 17 5.5 17 2 12 2 12Zm6-1.2a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z"/></svg>';
const ICON_HOT = '<svg viewBox="0 0 24 24"><path d="M12 2s6 5.6 6 11a6 6 0 0 1-12 0c0-2.4 1.2-4.6 2.6-6.2.3 1.7 1.2 3.2 2.4 3.9C11 7.6 12 2 12 2Z"/></svg>';
const ICON_RULER = '<svg viewBox="0 0 24 24"><path d="M11 2h2v14h3l-4 6-4-6h3z"/></svg>';
function markerFor(it) {
  if (it.type === 'measure') return L_.marker([it.lat, it.lng], {icon: L_.divIcon({className: '', html: `<div class="pin" style="background:#4b5b66;width:24px;height:24px">${ICON_RULER}</div>`, iconSize: [24, 24], iconAnchor: [12, 12], popupAnchor: [0, -12]})});
  const col = it.type === 'catch' ? 'var(--accent)' : (it.color || COLORS[0]);
  return L_.marker([it.lat, it.lng], {icon: L_.divIcon({className: '', html: `<div class="pin" style="background:${col}">${it.type === 'catch' ? ICON_FISH : ICON_HOT}</div>`, iconSize: [30, 30], iconAnchor: [15, 15], popupAnchor: [0, -14]})});
}
function measurePopup(it) {
  const box = document.createElement('div');
  box.innerHTML = `<b>Uppmätt ${fmt(it.measured)} m</b><br><span class="muted">${esc(when(it.time))}</span>`
    + (it.depthDG != null ? `<br>Kartan: ${fmt(it.depthDG)} m vid full sjö<br>Gav vattenstånd −${fmt(it.impliedLevel)} m` : '')
    + (it.note ? `<br><i>${esc(it.note)}</i>` : '') + '<button class="pbtn" type="button" data-del>Ta bort mätningen</button>';
  box.querySelector('[data-del]').addEventListener('click', async () => { S.map.closePopup(); if (await confirmSheet('Ta bort mätningen?', 'Ta bort')) { await delItem(it.id); await reloadItems(); toast('Borttagen'); } });
  return box;
}
function itemPopup(it) {
  if (it.type === 'measure') return measurePopup(it);
  const dNow = actual(depthAtDG(it.lat, it.lng));
  const box = document.createElement('div');
  let h = it.type === 'catch'
    ? `<b>${esc(it.species || 'Fisk')}</b>${it.weight ? ' · ' + esc(it.weight) + ' g' : ''}${it.length ? ' · ' + esc(it.length) + ' cm' : ''}<br>${esc(when(it.time))}`
      + (it.depthThen != null ? `<br>Djup då: ${fmt(it.depthThen)} m (vattenstånd −${fmt(it.level ?? 0)} m)` : '')
      + (it.bait ? `<br>Bete: ${esc(it.bait)}` : '')
    : `<b>${esc(it.name || 'Het plats')}</b><br><span class="muted">Sparad ${esc(when(it.time))}</span>`;
  if (dNow != null) h += `<br>Djup idag: ${dNow <= 0 ? 'torrlagt' : fmt(dNow) + ' m'}`;
  if (it.note) h += `<br><i>${esc(it.note)}</i>`;
  if (it.photo) h += `<br><img class="photo" alt="" src="${esc(it.photo)}">`;
  h += `<button class="pbtn" type="button" data-edit>Ändra</button>`;
  box.innerHTML = h;
  box.querySelector('[data-edit]').addEventListener('click', () => { S.map.closePopup(); editItem(it); });
  return box;
}
function drawItems() {
  Object.values(S.markers).forEach(m => m.remove()); S.markers = {};
  for (const it of S.items) {
    const m = markerFor(it).addTo(S.map);
    m.bindPopup(() => itemPopup(it), {maxWidth: 260});
    S.markers[it.id] = m;
  }
}
async function reloadItems() { S.items = (await allItems()).sort((a, b) => b.time.localeCompare(a.time)); drawItems(); }

function here() {
  if (S.pos && Date.now() - S.pos.t < 120000) return {lat: S.pos.lat, lng: S.pos.lng, src: 'gps'};
  const c = S.map.getCenter(); return {lat: c.lat, lng: c.lng, src: 'center'};
}
function newCatch(at) {
  const p = at || here();
  const dg = depthAtDG(p.lat, p.lng);
  const it = {id: uid(), type: 'catch', lat: p.lat, lng: p.lng, time: new Date().toISOString(), level: S.level ?? 0,
    depthDG: dg, depthThen: dg == null ? null : dg - (S.level ?? 0)};
  editItem(it, true, p.src === 'center' ? 'Ingen färsk GPS-position – fångsten sparas mitt på kartan. Flytta kartan först om det behövs.' : '');
}
function newSpot(at) {
  const p = at || here();
  editItem({id: uid(), type: 'spot', lat: p.lat, lng: p.lng, time: new Date().toISOString(), color: COLORS[0], name: ''}, true,
    p.src === 'center' ? 'Platsen sparas mitt på kartan.' : '');
}
function editItem(it, isNew, warn) {
  const isC = it.type === 'catch';
  const dt = new Date(it.time); const local = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  openSheet(`<h2>${isNew ? (isC ? 'Ny fångst' : 'Ny het plats') : (isC ? 'Fångst' : 'Het plats')}</h2>
    ${warn ? `<p class="muted">${esc(warn)}</p>` : ''}
    ${isC ? `<p class="muted">${it.depthThen != null ? 'Djup: ' + fmt(it.depthThen) + ' m vid vattenstånd −' + fmt(it.level ?? 0) + ' m' : 'Utanför djupkartan'}</p>
      <label for="fSp">Art</label><select id="fSp">${SPECIES.map(s => `<option${s === it.species ? ' selected' : ''}>${s}</option>`).join('')}</select>
      <div class="row"><div><label for="fW">Vikt (g)</label><input id="fW" type="number" inputmode="numeric" value="${esc(it.weight || '')}"></div>
      <div><label for="fL">Längd (cm)</label><input id="fL" type="number" inputmode="decimal" value="${esc(it.length || '')}"></div></div>
      <label for="fB">Bete / metod</label><input id="fB" value="${esc(it.bait || '')}" placeholder="t.ex. jigg, mask, fluga">`
    : `<label for="fN">Namn</label><input id="fN" value="${esc(it.name || '')}" placeholder="t.ex. Grynnan vid Pulviken">
      <label>Färg</label><div class="colors">${COLORS.map(c => `<button type="button" data-c="${c}" style="background:${c}" class="${c === it.color ? 'on' : ''}" aria-label="Färg"></button>`).join('')}</div>`}
    <label for="fT">Tid</label><input id="fT" type="datetime-local" value="${local}">
    <label for="fNo">Anteckning</label><textarea id="fNo">${esc(it.note || '')}</textarea>
    ${isC ? `<label for="fP">Foto</label><input id="fP" type="file" accept="image/*">${it.photo ? `<img class="photo" id="fPrev" alt="" src="${esc(it.photo)}">` : '<img class="photo" id="fPrev" alt="" hidden>'}` : ''}
    <div class="btns">${isNew ? '<button class="ghost" id="fCancel" type="button">Avbryt</button>' : '<button class="danger" id="fDel" type="button">Ta bort</button>'}<button class="primary" id="fSave" type="button">Spara</button></div>`);
  let photo = it.photo || null, color = it.color;
  if (isC) $('fP').addEventListener('change', async e => { const f = e.target.files[0]; if (f) { photo = await shrink(f); $('fPrev').src = photo; $('fPrev').hidden = false; } });
  else $('sheetBody').querySelectorAll('[data-c]').forEach(b => b.addEventListener('click', () => {
    color = b.dataset.c; $('sheetBody').querySelectorAll('[data-c]').forEach(x => x.classList.toggle('on', x === b)); }));
  $('fCancel')?.addEventListener('click', closeSheet);
  $('fDel')?.addEventListener('click', async () => { if (await confirmSheet('Ta bort ' + (isC ? 'fångsten' : 'platsen') + '?', 'Ta bort')) { await delItem(it.id); await reloadItems(); toast('Borttagen'); } });
  $('fSave').addEventListener('click', async () => {
    const t = $('fT').value ? new Date($('fT').value) : new Date(it.time);
    const o = {...it, time: t.toISOString(), note: $('fNo').value.trim()};
    if (isC) Object.assign(o, {species: $('fSp').value, weight: $('fW').value, length: $('fL').value, bait: $('fB').value.trim(), photo});
    else Object.assign(o, {name: $('fN').value.trim() || 'Het plats', color});
    await putItem(o); closeSheet(); await reloadItems(); toast(isC ? 'Fångst sparad' : 'Plats sparad');
  });
}
function shrink(file) {
  return new Promise((res, rej) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const s = Math.min(1, 900 / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', .72));
    };
    img.onerror = rej; img.src = url;
  });
}

/* ---------- Measured depth -> water level ---------- */
function measureSheet(at) {
  const p = at || here();
  const dg = depthAtDG(p.lat, p.lng);
  if (dg == null) { toast('Platsen ligger utanför djupkartan'); return; }
  const todays = S.items.filter(i => i.type === 'measure' && dayOf(i.time) === today() && i.impliedLevel != null);
  openSheet(`<h2>Uppmätt djup</h2>
    <p class="muted">${p.src === 'center' ? 'Ingen färsk GPS – mätpunkten blir mitt på kartan. ' : p.src === 'gps' ? 'Mätpunkt: din GPS-position. ' : 'Mätpunkt: där du tryckte på kartan. '}Kartan säger <b>${fmt(dg)} m</b> här när sjön är full (DG).</p>
    <label for="mD">Djup du mätte (m)</label><input id="mD" type="number" inputmode="decimal" step="0.1" min="0" placeholder="t.ex. 3,4">
    <div class="big" id="mRes">–</div>
    <p class="muted" id="mTxt">Skriv in djupet så räknar appen ut dagens vattenstånd.</p>
    ${todays.length ? `<p class="muted">Du har ${todays.length} mätning${todays.length > 1 ? 'ar' : ''} till idag. Vattenståndet blir medelvärdet av alla dagens mätningar, så att enstaka fel jämnas ut.</p>` : ''}
    <label for="mN">Anteckning</label><input id="mN" placeholder="t.ex. ekolod, sänke">
    <div class="btns"><button class="ghost" id="mCancel" type="button">Avbryt</button><button class="primary" id="mSave" type="button">Spara och använd</button></div>
    <p class="muted">Tips: mät där botten är jämn, inte på en brant kant. Positionen kan avvika 10–30 m och kartans djup är ungefärliga, så flera mätningar på olika ställen ger bäst resultat.</p>`);
  const val = () => parseFloat(String($('mD').value).replace(',', '.'));
  $('mD').addEventListener('input', () => {
    const m = val(); if (isNaN(m)) { $('mRes').textContent = '–'; return; }
    const lv = dg - m;
    $('mRes').textContent = lv >= 0 ? '−' + fmt(lv) + ' m' : '+' + fmt(-lv) + ' m';
    $('mTxt').textContent = lv >= 0 ? 'Vattnet står ca ' + fmt(lv) + ' m under DG enligt den här mätningen.' : 'Mätningen är djupare än kartan vid full sjö. Kartan stämmer troligen inte exakt här – vattenståndet sätts till 0 (full sjö).';
  });
  $('mCancel').addEventListener('click', closeSheet);
  $('mSave').addEventListener('click', async () => {
    const m = val(); if (isNaN(m) || m < 0) { toast('Ange ett djup'); return; }
    const it = {id: uid(), type: 'measure', lat: p.lat, lng: p.lng, time: new Date().toISOString(), measured: m, depthDG: dg, impliedLevel: Math.max(0, dg - m), note: $('mN').value.trim()};
    await putItem(it); await reloadItems();
    const all = S.items.filter(i => i.type === 'measure' && dayOf(i.time) === today() && i.impliedLevel != null);
    const avg = all.reduce((a, i) => a + i.impliedLevel, 0) / all.length;
    await setLevel(Math.round(avg * 10) / 10, 'measure'); closeSheet();
    toast(all.length > 1 ? `Vattenstånd −${fmt(S.level)} m (medel av ${all.length} mätningar)` : `Vattenstånd satt till −${fmt(S.level)} m`);
  });
  setTimeout(() => $('mD')?.focus(), 200);
}

/* ---------- Log / list ---------- */
function listSheet(tab = 'catch', filter = '') {
  const items = S.items.filter(i => i.type === tab && (!filter || i.species === filter));
  const species = [...new Set(S.items.filter(i => i.type === 'catch').map(i => i.species))];
  const nC = S.items.filter(i => i.type === 'catch').length, nS = S.items.filter(i => i.type === 'spot').length;
  openSheet(`<div class="seg"><button type="button" data-tab="catch" class="${tab === 'catch' ? 'on' : ''}">Fångster (${nC})</button><button type="button" data-tab="spot" class="${tab === 'spot' ? 'on' : ''}">Heta platser (${nS})</button></div>
    ${tab === 'catch' && species.length > 1 ? `<select id="lf" aria-label="Filtrera art"><option value="">Alla arter</option>${species.map(s => `<option${s === filter ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select>` : ''}
    <ul class="list">${items.map(i => `<li data-id="${esc(i.id)}">
      ${i.photo ? `<img class="thumb" alt="" src="${esc(i.photo)}">` : `<span class="dot" style="background:${i.type === 'catch' ? 'var(--accent)' : esc(i.color)}"></span>`}
      <div class="t"><b>${esc(i.type === 'catch' ? (i.species || 'Fisk') + (i.weight ? ' · ' + i.weight + ' g' : '') : i.name)}</b>
      <span class="muted">${esc(when(i.time))}${i.type === 'catch' && i.depthThen != null ? ' · ' + fmt(i.depthThen) + ' m djup · −' + fmt(i.level ?? 0) + ' m' : ''}</span></div></li>`).join('')
      || `<li class="muted">${tab === 'catch' ? 'Inga fångster än. Tryck på Fisk! när du får napp.' : 'Inga heta platser än. Tryck länge på kartan eller på Het plats.'}</li>`}</ul>
    <h2 style="margin-top:18px">Säkerhetskopia</h2>
    <p class="muted">Allt sparas bara i den här telefonen. Exportera ibland och spara filen i iCloud Drive.</p>
    <div class="btns"><button class="ghost" id="bExp" type="button">Exportera</button><button class="ghost" id="bImp" type="button">Importera</button></div>
    <input type="file" id="impFile" accept="application/json,.json" hidden>
    <div class="btns"><button class="ghost" id="bClose" type="button">Stäng</button></div>`);
  $('sheetBody').querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => listSheet(b.dataset.tab)));
  $('lf')?.addEventListener('change', e => listSheet('catch', e.target.value));
  $('sheetBody').querySelectorAll('li[data-id]').forEach(li => li.addEventListener('click', () => {
    const it = S.items.find(x => x.id === li.dataset.id); closeSheet();
    S.follow = false; $('btnMe').classList.remove('on');
    S.map.setView([it.lat, it.lng], Math.max(S.map.getZoom(), 16)); S.markers[it.id]?.openPopup();
  }));
  $('bExp').addEventListener('click', exportData);
  $('bImp').addEventListener('click', () => $('impFile').click());
  $('impFile').addEventListener('change', importData);
  $('bClose').addEventListener('click', closeSheet);
}
async function exportData() {
  const blob = new Blob([JSON.stringify({app: 'lofssjon', v: 1, exported: new Date().toISOString(), levels: S.levels, items: S.items})], {type: 'application/json'});
  const name = `lofssjon-logg-${today()}.json`;
  try {
    const f = new File([blob], name, {type: 'application/json'});
    if (navigator.canShare && navigator.canShare({files: [f]})) { await navigator.share({files: [f], title: name}); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove();
}
async function importData(e) {
  const f = e.target.files[0]; if (!f) return;
  try {
    const d = JSON.parse(await f.text()); if (d.app !== 'lofssjon') throw new Error('fel fil');
    for (const it of d.items || []) await putItem(it);
    S.levels = {...(d.levels || {}), ...S.levels}; await kvSet('levels', S.levels);
    await reloadItems(); closeSheet(); toast(`Importerade ${(d.items || []).length} poster`);
  } catch (err) { toast('Kunde inte importera filen'); }
}

/* ---------- Layers sheet ---------- */
function layersSheet() {
  openSheet(`<h2>Kartlager</h2>
    <div class="seg"><button type="button" data-base="osm" class="${S.base !== 'sat' ? 'on' : ''}">Karta</button><button type="button" data-base="sat" class="${S.base === 'sat' ? 'on' : ''}">Satellit</button></div>
    <div class="sw"><label for="lD" style="margin:0;color:var(--ink)">Djupfärger efter dagens vattenstånd</label><input type="checkbox" id="lD" ${S.showDepth ? 'checked' : ''}></div>
    <div class="sw"><label for="lL" style="margin:0;color:var(--ink)">Djuplinjer och grynnor från originalkartan</label><input type="checkbox" id="lL" ${S.showLines ? 'checked' : ''}></div>
    <div class="sw"><label for="lM" style="margin:0;color:var(--ink)">Djupsiffror efter dagens vattenstånd</label><input type="checkbox" id="lM" ${S.showMarks ? 'checked' : ''}></div>
    <div class="sw"><label for="lI" style="margin:0;color:var(--ink)">Beräknade kurvor för dagens vattenstånd</label><input type="checkbox" id="lI" ${S.showIso ? 'checked' : ''}></div>
    <div class="sw"><label for="lP" style="margin:0;color:var(--ink)">Originalkartan (foto)</label><input type="checkbox" id="lP" ${S.showPhoto ? 'checked' : ''}></div>
    <label for="lO">Genomskinlighet originalkarta</label><input type="range" id="lO" min="0.2" max="1" step="0.05" value="${S.photoOpacity}">
    <p class="muted">Djupzonerna är spårade ur ett foto av kartan och djupen mellan kurvorna är beräknade. Se dem som ungefärliga. Kartan täcker bara västra delen av sjön, från Skäftänget till djuphålan vid Byggdegård. Positionen kan avvika 10–30 m.</p>
    <p class="muted">Kartunderlag: Djupkarta Lofssjön, Myrica AB / Sportfiskekartor.se 2018, © Lofsdalen-Gläte FVOF. Endast för privat bruk. Bakgrund © OpenStreetMap, satellit © Esri.</p>
    <div class="btns"><button class="ghost" id="lLock" type="button">Glöm kartan</button><button class="primary" id="lClose" type="button">Klar</button></div>`);
  $('lD').addEventListener('change', e => { S.showDepth = e.target.checked; S.showDepth ? S.layers.depth.addTo(S.map) : S.layers.depth.remove(); renderLegend(); kvSet('prefs', prefs()); });
  $('lM').addEventListener('change', e => { S.showMarks = e.target.checked; renderMarks(); kvSet('prefs', prefs()); });
  $('lI').addEventListener('change', e => { S.showIso = e.target.checked; renderMarks(); kvSet('prefs', prefs()); });
  $('lL').addEventListener('change', e => { S.showLines = e.target.checked; if (S.layers.lines) S.showLines ? S.layers.lines.addTo(S.map) : S.layers.lines.remove(); kvSet('prefs', prefs()); });
  $('lP').addEventListener('change', e => { S.showPhoto = e.target.checked; S.showPhoto ? S.layers.photo.addTo(S.map) : S.layers.photo.remove(); kvSet('prefs', prefs()); });
  $('lO').addEventListener('input', e => { S.photoOpacity = +e.target.value; S.layers.photo.setOpacity(S.photoOpacity); kvSet('prefs', prefs()); });
  $('lClose').addEventListener('click', closeSheet);
  $('sheetBody').querySelectorAll('[data-base]').forEach(b => b.addEventListener('click', () => setBase(b.dataset.base)));
  $('lLock').addEventListener('click', async () => { if (await confirmSheet('Ta bort den upplåsta kartan från telefonen? Dina fångster och platser ligger kvar.', 'Glöm kartan')) { await kvSet('mapdata', null); location.reload(); } });
}
function setBase(v) {
  S.base = v; S.layers.osm.remove(); S.layers.sat.remove();
  (v === 'sat' ? S.layers.sat : S.layers.osm).addTo(S.map).bringToBack();
  $('sheetBody').querySelectorAll('[data-base]').forEach(x => x.classList.toggle('on', x.dataset.base === v));
  kvSet('prefs', prefs());
}
const prefs = () => ({base: S.base, showLines: S.showLines, showIso: S.showIso, showMarks: S.showMarks, showDepth: S.showDepth, showPhoto: S.showPhoto, photoOpacity: S.photoOpacity});

/* ---------- Map ---------- */
let L_;
async function init() {
  L_ = window.L;
  try { navigator.storage?.persist?.(); } catch (e) {}
  let data = await kvGet('mapdata').catch(() => null);
  if (!data || (data.version || 1) < 4) data = await askUnlock();
  loadDepth(data); S.labels = (data.labels || []).filter(l => l.length === 3 && Math.abs(l[0]) <= 90);
  Object.assign(S, (await kvGet('prefs')) || {});

  S.canvas = L_.canvas({padding: .3});
  S.map = L_.map('map', {zoomControl: false, zoomSnap: 0.25, attributionControl: true, maxZoom: 19, minZoom: 11});
  S.layers.osm = L_.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 19, maxNativeZoom: 19, attribution: '© OpenStreetMap'});
  S.layers.sat = L_.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {maxZoom: 19, maxNativeZoom: 18, attribution: 'Satellit © Esri, Maxar, Earthstar Geographics'});
  (S.base === 'sat' ? S.layers.sat : S.layers.osm).addTo(S.map);
  fetch('lake.json').then(r => r.json()).then(rings => { S.layers.lake = L_.polygon(rings, {color: '#0d2b3e', weight: 1, fill: false, interactive: false}).addTo(S.map); }).catch(() => {});
  S.layers.photo = L_.imageOverlay('data:image/webp;base64,' + data.photoB64, data.photo.bounds, {opacity: S.photoOpacity, interactive: false});
  if (S.showPhoto) S.layers.photo.addTo(S.map);
  S.map.createPane('linesPane').style.zIndex = 450;
  if (data.linesB64) { S.layers.lines = L_.imageOverlay('data:image/webp;base64,' + data.linesB64, data.lines.bounds, {opacity: .9, interactive: false, pane: 'linesPane'}); if (S.showLines) S.layers.lines.addTo(S.map); }
  S.map.fitBounds(S.meta.bounds, {padding: [0, 0]}); S.map.setZoom(S.map.getZoom() + 0.75, {animate: false});

  await loadLevels();
  renderDepth();
  await reloadItems();
  startGps();

  S.map.on('click', e => {
    const d = actual(depthAtDG(e.latlng.lat, e.latlng.lng)), dg = depthAtDG(e.latlng.lat, e.latlng.lng);
    const box = document.createElement('div');
    box.innerHTML = (d == null ? '<b>Utanför djupkartan</b>' : `<b>${d <= 0 ? 'Torrlagt' : fmt(d) + ' m djup'}</b><br><span class="muted">${fmt(dg)} m vid full sjö (DG)</span>`)
      + '<button class="pbtn" type="button" data-s>Spara som het plats</button>' + (dg != null ? '<button class="pbtn" type="button" data-m>Jag har mätt djupet här</button>' : '') + '<button class="pbtn acc" type="button" data-c>Fångst här</button>';
    box.querySelector('[data-s]').addEventListener('click', () => { S.map.closePopup(); newSpot({lat: e.latlng.lat, lng: e.latlng.lng}); });
    box.querySelector('[data-m]')?.addEventListener('click', () => { S.map.closePopup(); measureSheet({lat: e.latlng.lat, lng: e.latlng.lng, src: 'tap'}); });
    box.querySelector('[data-c]').addEventListener('click', () => { S.map.closePopup(); newCatch({lat: e.latlng.lat, lng: e.latlng.lng}); });
    L_.popup({maxWidth: 240}).setLatLng(e.latlng).setContent(box).openOn(S.map);
  });
  S.map.on('dragstart', () => { if (S.follow) { S.follow = false; $('btnMe').classList.remove('on'); } });

  $('levelChip').addEventListener('click', levelSheet);
  $('btnFish').addEventListener('click', () => newCatch());
  $('btnSpot').addEventListener('click', () => newSpot());
  $('btnList').addEventListener('click', () => listSheet());
  $('btnLayers').addEventListener('click', layersSheet);
  $('btnMe').addEventListener('click', () => {
    S.follow = !S.follow; $('btnMe').classList.toggle('on', S.follow);
    if (S.follow && S.pos) S.map.setView([S.pos.lat, S.pos.lng], Math.max(S.map.getZoom(), 15));
    else if (S.follow) toast('Väntar på GPS…');
  });
  $('scrim').addEventListener('click', closeSheet);
  await loadAuto();
  addEventListener('online', loadAuto);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadAuto(); });
  if (S.levelDay !== today()) setTimeout(levelSheet, 600);
}

if ('serviceWorker' in navigator) addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
addEventListener('DOMContentLoaded', () => init().catch(e => { document.body.insertAdjacentHTML('beforeend', `<p style="position:fixed;top:40%;left:16px;right:16px;z-index:3000;background:#fff;padding:12px;border-radius:10px">Fel vid start: ${esc(e.message || e)}</p>`); }));
}
