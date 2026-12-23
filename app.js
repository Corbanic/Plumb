const $ = id => document.getElementById(id);
const fmt = (v, d = 0) => Number.isFinite(v) ? v.toFixed(d).replace(/^-(0(\.0+)?)$/, '$1') : '–';
const esc = s => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt()};`);
const form = $('trainer'), field = form.elements;

// What the screen looks like. localStorage.theme is where version 1.0 kept the light screen.
const VIEW = { sky: 'Night', bright: false, line: true, swivel: 2, pace: 1, baud: '115200', units: {} };
const saved = key => { try { return JSON.parse(localStorage[key]) || {}; } catch { return {}; } }; // missing or unreadable: use the defaults
const view = { ...VIEW, bright: localStorage.theme === 'light', ...saved('view') };
if (!SKIES[view.sky]) view.sky = VIEW.sky;
Object.assign(scene.look, saved('look'));

// ---- Storage

const db = new Promise((ok, no) => {
  const r = indexedDB.open('plumb', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('flights', { keyPath: 'id' });
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function store(mode, run) {
  const tx = (await db).transaction('flights', mode), r = run(tx.objectStore('flights'));
  return new Promise((ok, no) => { tx.oncomplete = () => ok(r.result); tx.onabort = () => no(tx.error); });
}
const save = f => store('readwrite', s => s.put(f)).catch(e => { notice = `Flight not saved: ${e.message}. Export it as CSV now`; });

let flights = [], selected = null, notice = '';
function keep(f) {
  save(f);
  flights = [f, ...flights.filter(x => x.id !== f.id)];
  selected = f.id;
  listFlights();
}

// ---- Live data

let rows = [], state = analyze(rows), header = COLS;   // the flight being received
let shown = null;                                     // the last finished flight, until the next launch
let current = null;                                   // its saved record, created at launch
let latest = null, lastAt = 0, damaged = 0, backwards = 0, boardSays = '', cardSays = '', sealed = false, simulated = false;

function feed(line) {
  line = line.trim();
  if (!line) return;
  if (line.startsWith('# SD')) { cardSays = line.slice(1).trim(); return; }
  if (line[0] === '#') { boardSays = line.slice(1).trim(); $('sendNote').textContent = `Board: ${boardSays}`; return; }
  const body = unseal(line);
  if (body === null || (sealed && body === line)) { damaged++; return; } // once a board sends checksums, a row without one is damaged
  sealed = body !== line;
  line = body;
  const h = headerOf(line);
  if (h) { header = h; return; }
  const r = parseRow(line, header), now = performance.now();
  if (!r) { damaged++; return; }
  const prev = rows.at(-1);
  if (prev && r.t <= prev.t) {
    if (++backwards < 3) return;                       // one bad clock value is noise, three is a board restart
    finish(); rows = [];
  } else if (prev && r.t - prev.t > now - lastAt + 2000) { damaged++; return; }
  backwards = 0; lastAt = now; latest = r;
  rows.push(r);
  if (state.launch < 0) while (rows[0].t < r.t - 10000) rows.shift();
  state = analyze(rows);
  if (state.launch < 0) return;
  if (!current) {
    shown = null;
    const at = new Date();
    current = { id: at.getTime(), simulated, name: `${simulated ? 'Simulated' : 'Flight'}, ${at.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`, rows, rocket: simulated ? { ...DEMO_ROCKET, chute: scene.look.chute ? DEMO_ROCKET.chute : 50 } : currentRocket() };
  }
  if (state.landed >= 0) finish();
  else if (rows.length % 40 === 0) save(current);     // every 2 s, so a crash loses little
}

function finish() {
  if (!current) return;
  keep(current);
  shown = { rows, state };
  current = null; rows = []; state = analyze(rows);
}
function restart() { finish(); shown = latest = null; rows = []; state = analyze(rows); header = COLS; damaged = 0; sealed = false; boardSays = cardSays = notice = ''; }

let port = null, reader = null, closing = false, openedAt = 0;
async function connect() {
  if (port) { closing = true; await reader?.cancel().catch(() => {}); return; }
  if (!navigator.serial) { notice = 'This browser has no USB serial access. Use the Windows app, or Chrome, Edge or Brave'; return; }
  let p;
  try { p = await navigator.serial.requestPort(); } catch { return; } // closed the picker
  try { await p.open({ baudRate: +$('baud').value }); }
  catch { notice = 'Could not open the port. Close the Arduino Serial Monitor and try again'; return; }
  stopSimulation();
  if (simulated) restart();
  simulated = closing = sealed = false; port = p; notice = cardSays = ''; damaged = 0; latest = null; openedAt = performance.now();
  let buf = '', first = true;
  const text = new TextDecoder();
  while (p.readable && !closing) {                    // a framing error replaces p.readable, so keep going
    reader = p.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (buf + text.decode(value, { stream: true })).split('\n');
        buf = lines.pop().slice(-500);
        if (first && lines.length) { lines.shift(); first = false; } // joined mid-line
        lines.forEach(feed);
      }
    } catch { damaged++; } finally { reader.releaseLock(); }
  }
  await p.close().catch(() => {});
  port = reader = null;
  if (current) keep({ ...current });                  // unplugged mid-flight: what arrived is safe, reconnecting continues it
  if (!closing) notice = 'The board was unplugged';
}

async function send(text) {
  const w = port.writable.getWriter();
  try { await w.write(new TextEncoder().encode(`${text}*${checksum(text)}\n`)); $('sendNote').textContent = 'Sent, waiting for the board to confirm'; }
  catch (e) { $('sendNote').textContent = `Not sent: ${e.message}`; }
  finally { w.releaseLock(); }
}

let timer = 0;
function stopSimulation() { clearInterval(timer); timer = 0; }
function simulateFlight() {
  if (timer) { stopSimulation(); restart(); return; }
  restart(); simulated = true; show('track');
  // With steering off nothing turns the rocket, so it keeps the lean it launched with. With no parachute it falls at up to 50 m/s.
  const { tvc, chute } = scene.look, lines = demoFlight({ gust: 0, seed: Date.now() % 1000, chute, ...(!tvc && { k: 0, g: { kp: 0, ki: 0, kd: 0 } }) });
  let i = 0, clock = 0, last = performance.now();
  timer = setInterval(() => {
    const now = performance.now();
    clock += (now - last) * view.pace; last = now;
    while (i < lines.length && i * 50 <= clock) feed(lines[i++]);
    if (i >= lines.length) stopSimulation();
  }, 50);
}

// ---- Units. Everything is stored in the first unit of each kind and converted only for display.

const UNITS = { // [multiplier, extra decimals]
  speed: { 'm/s': [1, 0], 'km/h': [3.6, 0], 'ft/s': [3.28084, 0], mph: [2.23694, 0] },
  height: { m: [1, 0], ft: [3.28084, 0] },
  load: { g: [1, 0], 'm/s²': [9.80665, 0], 'ft/s²': [32.174, 0] },
  angle: { '°': [1, 0], rad: [Math.PI / 180, 2] },
  time: { s: [1, 0], ms: [1000, -1] },
  length: { cm: [1, 0], mm: [10, 0], in: [1 / 2.54, 1], ft: [1 / 30.48, 2] },
  force: { N: [1, 0], lbf: [0.224809, 2] },
  mass: { g: [1, 0], kg: [0.001, 2], oz: [0.035274, 1], lb: [0.00220462, 2] },
  response: { ms: [1, 0], s: [0.001, 3] },
};
const UNIT_NAMES = { speed: 'Speed', height: 'Height', load: 'Load', angle: 'Angle', time: 'Time', length: 'Rocket size', force: 'Thrust', mass: 'Mass', response: 'Servo response' };
const SYSTEMS = { Metric: {}, US: { speed: 'mph', height: 'ft', length: 'in', force: 'lbf', mass: 'oz' } };
const unit = type => UNITS[type][view.units[type]] ? view.units[type] : Object.keys(UNITS[type])[0];
const factor = type => type ? UNITS[type][unit(type)][0] : 1;
const amount = (type, v, d = 0) => fmt(v * factor(type), Math.max(0, d + UNITS[type][unit(type)][1])).replace('-', '\u2212');
const says = (type, v, d) => `${amount(type, v, d)}${unit(type) === '°' ? '' : ' '}${unit(type)}`;

// A number box shows the chosen unit, but keeps the stored value beside it so switching units never rounds it away.
const showBox = i => { i.value = +(i.dataset.si * factor(i.dataset.type)).toPrecision(5); };
function readBox(i) {
  const v = i.value === '' ? NaN : i.value / factor(i.dataset.type), lo = +(i.dataset.lo ?? 0), hi = +(i.dataset.hi ?? Infinity);
  const good = v <= hi * 1.0001 && (i.dataset.lo === undefined ? v > 0 : v >= lo * 0.9999);
  i.setCustomValidity(good ? '' : hi < Infinity ? `Use a number from ${+(lo * factor(i.dataset.type)).toPrecision(4)} to ${+(hi * factor(i.dataset.type)).toPrecision(4)}` : 'Use a number above zero');
  if (good) i.dataset.si = v;
}

// ---- Charts

function ticks(lo, hi, n) {
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].find(m => m * p >= raw) * p, out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step / 1e6; v += step) out.push(+v.toPrecision(10));
  return out;
}

let hoverX = null;
// series: [{ points: [[x, y]], before }], x in seconds, y in the unit of `type` it is stored in. The first series is the one read out on hover.
function chart(el, { series, events = [], type, name, xMin = 0, minTop = 1 }) {
  const f = factor(type), W = el.clientWidth, H = el.clientHeight, L = 52, R = 12, T = events.length ? 48 : 12, B = 24;
  if (!W) return;
  let x0 = xMin, x1 = xMin + 1, y0 = 0, y1 = minTop;
  for (const s of series) for (const [x, y] of s.points) if (Number.isFinite(y)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  y1 += (y1 - y0) * 0.04;
  const X = x => L + (x - x0) / (x1 - x0) * (W - L - R), Y = y => H - B - (y - y0) / (y1 - y0) * (H - T - B);
  let svg = '';
  for (const v of ticks(y0 * f, y1 * f, H > 240 ? 5 : H > 120 ? 3 : 2)) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(v / f)}" y2="${Y(v / f)}" stroke="var(--line)"/><text x="${L - 8}" y="${Y(v / f) + 4}" text-anchor="end">${v}</text>`;
  const tf = factor('time');
  for (const v of ticks(x0 * tf, x1 * tf, W / 110)) svg += `<text x="${X(v / tf)}" y="${H - 4}" text-anchor="middle">${v} ${unit('time')}</text>`;
  let lastX = -99, row = 0;
  for (const [x, label] of events) {
    row = X(x) - lastX < 76 ? row + 1 : 0; lastX = X(x);
    const end = lastX > W - 76;
    svg += `<line x1="${lastX}" x2="${lastX}" y1="${row * 16 + 4}" y2="${H - B}" stroke="var(--muted)" stroke-opacity=".5"/><text x="${lastX + (end ? -6 : 6)}" y="${row * 16 + 12}" text-anchor="${end ? 'end' : 'start'}">${label}</text>`;
  }
  for (const s of [...series].reverse()) {
    let d = '', pen = 'M';
    for (const [x, y] of s.points) if (Number.isFinite(y)) { d += `${pen}${X(x).toFixed(1)} ${Y(y).toFixed(1)}`; pen = 'L'; }
    svg += `<path d="${d}" fill="none" stroke-linejoin="round" ${s.before ? 'stroke="var(--muted)" stroke-width="2" stroke-dasharray="6 5"' : 'stroke="var(--ink)" stroke-width="2.5"'}/>`;
  }
  el.innerHTML = `<svg role="img" aria-label="${esc(name)}">${svg}<g class="cursor"></g></svg><div class="tip" hidden></div>`;
  const pts = series[0].points;
  el.cursor = () => {
    const g = el.querySelector('.cursor'), tip = el.querySelector('.tip');
    if (!tip) return; // the chart was cleared
    tip.hidden = hoverX === null || !pts.length || hoverX > pts.at(-1)[0] + 0.1; g.innerHTML = '';
    if (tip.hidden) return;
    const near = pts.reduce((a, b) => Math.abs(b[0] - hoverX) < Math.abs(a[0] - hoverX) ? b : a), x = X(near[0]);
    g.innerHTML = `<line x1="${x}" x2="${x}" y1="${T - 8}" y2="${H - B}" stroke="var(--ink)"/>` + (Number.isFinite(near[1]) ? `<circle cx="${x}" cy="${Y(near[1])}" r="4" fill="var(--ink)" stroke="var(--page)" stroke-width="2"/>` : '');
    const other = series[1]?.points, o = other?.length && hoverX <= other.at(-1)[0] ? other.reduce((a, b) => Math.abs(b[0] - hoverX) < Math.abs(a[0] - hoverX) ? b : a) : null;
    tip.textContent = `${says(type, near[1], 1)}${o ? `, dashed ${amount(type, o[1], 1)}` : ''} at ${says('time', near[0], 1)}`;
    tip.style.left = `${clamp(x - tip.offsetWidth / 2, 0, W - tip.offsetWidth)}px`;
  };
  const move = x => { hoverX = x; el.closest('section').querySelectorAll('.chart').forEach(c => c.cursor?.()); };
  el.onpointermove = e => move(x0 + clamp((e.clientX - el.getBoundingClientRect().left - L) / (W - L - R), 0, 1) * (x1 - x0));
  el.onpointerleave = el.onblur = () => move(null);
  el.tabIndex = 0;
  el.onkeydown = e => { const s = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (s) { e.preventDefault(); move(clamp((hoverX ?? x0) + s * (x1 - x0) / 100, x0, x1)); } };
  el.cursor();
}

function flightSeries(rows, a, value) {
  const zero = rows[a.launch < 0 ? rows.length - 1 : a.launch]?.t ?? 0;
  const step = Math.ceil(rows.length / 1500), points = [];
  rows.forEach((r, i) => { if (i % step === 0 || i === a.apogee || i === rows.length - 1) points.push([(r.t - zero) / 1000, value(r, i)]); });
  const events = [['launch', 'Liftoff'], ['burnout', 'Burnout'], ['apogee', 'Highest'], ['landed', 'Landed']]
    .filter(([k]) => a[k] >= 0 && !(k === 'apogee' && ['Boost', 'Coast'].includes(a.phase))).map(([k, l]) => [(rows[a[k]].t - zero) / 1000, l]);
  return { series: [{ points }], events };
}
const lean = r => Math.hypot(r.pitch, r.yaw);

// ---- Track

const dial = (id, v) => { let top = 40; while (Math.abs(v) > top) top *= 2; $(id).setAttribute('stroke-dasharray', `${Number.isFinite(v) ? Math.abs(v) / top * 100 : 0} 200`); };
function drawTrack() {
  const { rows: rs, state: a } = shown && state.launch < 0 ? shown : { rows, state };
  const last = rs.at(-1), flown = a.launch >= 0, height = last?.alt - a.base, speed = a.vel.at(-1), look = scene.look;
  const phases = [...$('phases').children], now = rs.length ? phases.findIndex(li => li.textContent === a.phase) : -1;
  phases.forEach((li, i) => { li.classList.toggle('past', i < now); li.toggleAttribute('aria-current', i === now); });
  const highest = flown ? says('height', rs[a.apogee].alt - a.base) : '–';
  $('title').textContent = now < 0 ? 'Standby' : a.phase;
  $('about').textContent = now < 0 ? 'Plug in your board and press Connect, or simulate a flight to look around. Flights save themselves when the rocket launches.'
    : { Pad: 'On the pad, waiting for liftoff.', Boost: look.tvc ? 'The motor is burning and steering the rocket back to vertical.' : 'The motor is burning. Steering is off, so it stays fixed.',
      Coast: 'The motor is out. The rocket is still climbing.', Descent: `Coming down at ${says('speed', Math.abs(speed))}.`, Landed: `Back on the ground. Highest point: ${highest}.` }[a.phase];
  $('fAlt').textContent = amount('height', height); dial('heightArc', height);
  $('fVel').textContent = amount('speed', speed); dial('speedArc', speed);
  $('fMax').textContent = highest;
  $('fAcc').textContent = last ? says('load', last.acc / 9.81, 1) : '–';
  // landed is -1 while flying, which at() reads as the latest row
  const secs = flown ? (rs.at(a.landed).t - rs[a.launch].t) / 1000 : 0;
  $('clock').textContent = `T+${String(Math.floor(secs / 60)).padStart(2, '0')}:${(Math.floor(secs % 60 * 10) / 10).toFixed(1).padStart(4, '0')}`;
  const angle = v => Number.isFinite(v) ? says('angle', v, 1) : '–';
  $('pitch').textContent = angle(latest?.pitch); $('yaw').textContent = angle(latest?.yaw);
  $('gimbalP').textContent = look.tvc ? angle(latest?.gimbal_p) : 'Fixed'; $('gimbalY').textContent = look.tvc ? angle(latest?.gimbal_y) : 'Fixed';
  const down = a.phase === 'Descent' || a.phase === 'Landed', num = v => Number.isFinite(v) ? v : 0;
  document.body.toggleAttribute('data-down', down);
  scene.wanted = { height: num(height), pitch: num(latest?.pitch), yaw: num(latest?.yaw), motor: [num(latest?.gimbal_p), num(latest?.gimbal_y)], flown, burning: flown && a.phase === 'Boost', falling: a.phase === 'Descent', landed: a.phase === 'Landed' };
  if (rs.length > 1) chart($('liveChart'), { series: flightSeries(rs, a, r => r.alt - a.base).series, type: 'height', name: `Height over time, now ${says('height', height)}`, minTop: 10, xMin: flown ? 0 : -10 });
  else $('liveChart').innerHTML = '';
}

function drawStatus() {
  const age = (performance.now() - lastAt) / 1000;
  $('status').textContent = notice || (timer ? 'Simulated flight'
    : !port ? 'Not connected'
    : latest ? (age > 2 ? `No signal for ${fmt(age)} s` : 'Receiving') + (damaged ? `, ${damaged} damaged rows skipped` : '') + (cardSays && `. ${cardSays}`)
    : performance.now() - openedAt < 6000 ? 'Waiting for data' : boardSays || 'Connected, but nothing readable. Check the baud rate in Settings');
  $('connect').textContent = port ? 'Disconnect' : 'Connect';
  $('simulate').textContent = timer ? 'Stop simulation' : 'Simulate a flight';
  $('simulate').disabled = $('baud').disabled = !!port;
  $('testGimbal').disabled = !port;
  $('send').disabled = !port || !trained || trained.simulated;
}

// ---- Customize

const YES_NO = [['On', true], ['Off', false]];
const CHOICES = { nose: Object.keys(NOSES).map(n => [n, n]), fins: [['None', 0], ['3', 3], ['4', 4]], tvc: YES_NO, chute: YES_NO, body: COLORS, trim: COLORS };
function drawBuild() {
  const r = scene.look;
  document.querySelectorAll('[data-look]').forEach(el => {
    const key = el.dataset.look, swatch = CHOICES[key] === COLORS, own = swatch && !COLORS.some(c => c[1] === r[key]);
    const press = (b, on) => b.setAttribute('aria-pressed', on);
    if (!el.children.length) {
      el.innerHTML = CHOICES[key].map(([name, v]) => swatch ? `<button class="s" aria-label="${name}"><span style="background:${v}"></span></button>` : `<button class="c">${name}</button>`).join('')
        + (swatch ? '<label class="s" title="Choose your own color"><input type="color" aria-label="Choose your own color"><span class="wheel"><i></i></span></label>' : '');
      CHOICES[key].forEach(([, v], i) => { el.children[i].onclick = () => restyle({ [key]: v }); });
      if (swatch) el.querySelector('input').oninput = e => restyle({ [key]: e.target.value });
    }
    CHOICES[key].forEach(([, v], i) => press(el.children[i], v === r[key]));
    if (swatch) { press(el.lastChild, own); el.querySelector('input').value = r[key]; el.querySelector('i').style.background = own ? r[key] : 'transparent'; }
  });
  if (document.activeElement !== $('name')) $('name').value = r.name;
  for (const id of ['length', 'width', 'finSize']) $(id).value = r[id];
  $('lengthText').textContent = says('length', r.length); $('widthText').textContent = says('length', r.width, 1); $('finSizeText').textContent = `${Math.round(r.finSize * 100)}%`;
  $('tip').textContent = `${!r.fins && !r.tvc ? 'With no fins and no steering, a real rocket would tumble. ' : ''}This changes how the rocket looks and what simulated flights do. It does not change a real rocket or its steering.`;
}
function restyle(part) {
  Object.assign(scene.look, part);
  localStorage.look = JSON.stringify(scene.look);
  scene.restyle(); drawBuild();
}
$('name').oninput = e => restyle({ name: e.target.value });
for (const id of ['length', 'width', 'finSize']) $(id).oninput = e => restyle({ [id]: +e.target.value });
$('resetLook').onclick = () => { $('name').blur(); restyle(LOOK); };
$('model').onpointerdown = e => { scene.held = true; e.target.setPointerCapture(e.pointerId); };
$('model').onpointermove = e => { if (e.buttons) scene.turn(e.movementX * 0.01, e.movementY * 0.006); };
$('model').onkeydown = e => { const d = { ArrowLeft: [-0.15, 0], ArrowRight: [0.15, 0], ArrowUp: [0, -0.1], ArrowDown: [0, 0.1] }[e.key]; if (d) { e.preventDefault(); scene.turn(...d); } };

// ---- Analyze

function listFlights() {
  $('flights').innerHTML = flights.map(f => {
    const s = summary(f.rows, analyze(f.rows));
    return `<li><button data-id="${f.id}" ${f.id === selected ? 'aria-current="true"' : ''}>${esc(f.name)}<br><span>${s ? says('height', s.apogee) : 'No launch found'}</span></button></li>`;
  }).join('');
  const was = field.source.value;
  field.source.innerHTML = '<option value="">Motor and rocket figures</option>' + flights.map(f => `<option value="${f.id}">${esc(f.name)}</option>`).join('');
  if (flights.some(f => String(f.id) === was)) field.source.value = was;
  drawSource();
  if (!$('analyze').hidden) drawDetail();
}

// The rocket as it was described before a launch. Each flight keeps its own copy, so later edits do not rewrite old predictions.
const FIGURES = [['thrust', 'Average thrust', 'force'], ['mass', 'Liftoff mass', 'mass'], ['fuel', 'Propellant', 'mass'], ['burn', 'Burn', 'time'], ['diameter', 'Diameter', 'length', 0.1], ['cd', 'Drag coefficient'], ['chute', 'Descent speed', 'speed']]; // diameter is stored in mm
const DEMO_ROCKET = { thrust: 18, mass: 1000, fuel: 60, burn: 3.4, diameter: 74, cd: 0.75, chute: 5 }; // describes demoFlight()
function currentRocket() {
  try { if (localStorage.rocket) return JSON.parse(localStorage.rocket); } catch { /* unreadable settings fall back to defaults */ }
  return { ...DEMO_ROCKET, thrust: +field.thrust.dataset.si, mass: +field.mass.dataset.si };
}

let against = ''; // '', 'predict' or the id of another flight
function comparison(f, base) {
  const g = flights.find(x => String(x.id) === against && x !== f);
  const rs = against === 'predict' ? predict(f.rocket || currentRocket(), base) : g?.rows;
  if (!rs) return null;
  const a = analyze(rs);
  return a.launch < 0 ? null : { name: g ? g.name : 'Predicted', rows: rs, a, s: summary(rs, a) };
}

function drawComparison(f) {
  const a = analyze(f.rows), s = summary(f.rows, a) || {}, o = a.launch < 0 ? null : comparison(f, a.base);
  const fig = (label, key, type, d = 0) => {
    const diff = o && 100 * (s[key] - o.s[key]) / o.s[key];
    return `<p class="stat"><b>${label}</b><strong>${amount(type, s[key], d)}</strong><small>${unit(type)}</small>${o ? `<span>${against === 'predict' ? 'Predicted' : 'Other'} ${amount(type, o.s[key], d)}${Number.isFinite(diff) ? `, ${diff > 0 ? '+' : ''}${fmt(diff).replace('-', '\u2212')}%` : ''}</span>` : ''}</p>`;
  };
  $('peak').textContent = a.launch < 0 ? 'No launch' : says('height', s.apogee);
  $('stats').innerHTML = fig('Highest', 'apogee', 'height') + fig('Top speed', 'speed', 'speed') + fig('Peak load', 'load', 'load', 1) + fig('Burn', 'burn', 'time', 1) + fig('Most lean', 'tilt', 'angle', 1) + fig('Descent', 'descent', 'speed', 1) + fig('Flight time', 'time', 'time', 1);
  $('altKey').innerHTML = o ? `<span><i></i>${esc(f.name)}</span><span><i class="before"></i>${esc(o.name)}</span>` : '';
  $('cannot').textContent = against && !o ? against === 'predict' ? 'These figures cannot lift off. Thrust must beat the weight, and the propellant must weigh less than the rocket' : 'One of these flights has no launch to compare' : '';
  const dashed = value => o ? [{ points: flightSeries(o.rows, o.a, value(o)).series[0].points, before: true }] : [];
  const height = x => r => r.alt - x.a.base, speed = x => (r, i) => x.a.vel[i], me = { a };
  const main = flightSeries(f.rows, a, height(me));
  chart($('altChart'), { events: main.events, series: [...main.series, ...dashed(height)], type: 'height', name: `Height over time, highest ${says('height', s.apogee)}${o ? `, ${o.name} ${says('height', o.s.apogee)}` : ''}` });
  chart($('speedChart'), { series: [...flightSeries(f.rows, a, speed(me)).series, ...dashed(speed)], type: 'speed', name: `Vertical speed over time, top ${says('speed', s.speed)}` });
  const leaning = (rs, x) => { const b = x.launch < 0 ? [] : rs.slice(x.launch, (x.burnout < 0 ? x.apogee : x.burnout) + 1); return b.filter(r => Number.isFinite(lean(r))).map(r => [(r.t - b[0].t) / 1000, lean(r)]); };
  const burn = leaning(f.rows, a), other = o ? leaning(o.rows, o.a) : [];
  if (burn.length) chart($('tiltChart'), { series: [{ points: burn }, ...(other.length ? [{ points: other, before: true }] : [])], type: 'angle', name: `Lean while the motor burns, most ${says('angle', s.tilt, 1)}` });
  else $('tiltChart').innerHTML = '<p class="note">No lean data in this flight</p>';
}

function drawDetail() {
  const f = flights.find(f => f.id === selected) || flights[0];
  if (!f) { $('detail').innerHTML = '<div><h1>No flights yet</h1><p class="note" style="margin-top:16px">Fly, simulate a flight, or import a CSV file with columns named t (milliseconds) and alt (metres)</p></div>'; return; }
  if (against !== 'predict' && !flights.some(x => x !== f && String(x.id) === against)) against = '';
  const option = (value, label) => `<option value="${value}" ${value === against ? 'selected' : ''}>${esc(label)}</option>`, rocket = f.rocket || currentRocket(), named = type => type ? `, ${unit(type)}` : '';
  $('detail').innerHTML = `
    <div class="bar"><div><h1 id="peak" style="text-transform:none"></h1><p class="note" style="margin-top:12px">${esc(f.name)}</p></div>
      <label>Compare with<select id="against">${option('', 'Nothing')}${option('predict', 'Prediction')}${flights.filter(x => x !== f).map(x => option(String(x.id), x.name)).join('')}</select></label>
      <button class="b" id="export">Export CSV</button><button class="b quiet" id="remove">Delete</button></div>
    <div id="figures" ${against === 'predict' ? '' : 'hidden'}><h2><span>Figures behind the prediction</span></h2>
      <form class="fields">${FIGURES.map(([n, label, type, scale = 1]) => `<label>${label}${named(type)}<input name="${n}" type="number" step="any" required ${type ? `data-type="${type}"` : 'data-lo="0"'} data-si="${+rocket[n] * scale}"></label>`).join('')}</form>
      <p class="note">Set these before you fly. New launches save the latest figures with the flight. Changing them afterwards to match is a fit, not a prediction</p></div>
    <p class="note" id="cannot" role="status"></p>
    <div class="stats" id="stats"></div>
    <div><h2><span>Height</span>, ${unit('height')}</h2><div class="key" id="altKey"></div><div class="chart" id="altChart"></div></div>
    <div class="pair"><div><h2><span>Speed up and down</span>, ${unit('speed')}</h2><div class="chart" id="speedChart"></div></div>
    <div><h2><span>Lean under power</span>, ${unit('angle')}</h2><div class="chart" id="tiltChart"></div></div></div>`;
  drawComparison(f);
  $('against').onchange = e => { against = e.target.value; $('figures').hidden = against !== 'predict'; drawComparison(f); };
  const inputs = $('figures').querySelector('form'), boxes = [...inputs.querySelectorAll('input')];
  boxes.forEach(i => { showBox(i); i.oninput = () => readBox(i); });
  inputs.onsubmit = e => e.preventDefault();
  inputs.onchange = () => {
    if (!inputs.reportValidity()) return;
    f.rocket = Object.fromEntries(FIGURES.map(([n, , , scale = 1]) => [n, +(inputs.elements[n].dataset.si / scale).toPrecision(8)]));
    localStorage.rocket = JSON.stringify(f.rocket);
    save(f); drawComparison(f);
  };
  $('export').onclick = () => {
    const url = URL.createObjectURL(new Blob([toCsv(f.rows)], { type: 'text/csv' }));
    Object.assign(document.createElement('a'), { href: url, download: `${f.name.replace(/[^\w ]+/g, '-')}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  $('remove').onclick = async () => {
    if (!confirm(`Delete "${f.name}"? This cannot be undone`)) return;
    try { await store('readwrite', s => s.delete(f.id)); } catch (e) { notice = `Not deleted: ${e.message}`; return; }
    flights = flights.filter(x => x !== f); selected = null; listFlights();
  };
}

// ---- Train

const boxes = [...form.querySelectorAll('[data-si]')];
// Figures the chosen flight already answers are hidden, and switched off so an old mistake in one cannot block training.
function drawSource() { form.querySelectorAll('.motor').forEach(l => { l.hidden = !!field.source.value; l.querySelector('input').disabled = l.hidden; }); }

let trained = null;
function drawTraining() {
  $('key').hidden = $('gains').hidden = !trained;
  if (!trained) {
    $('verdict').textContent = 'Teach it to balance';
    $('verdictNote').textContent = 'Training flies your rocket thousands of times in simulation, with gusts and a crooked motor, and keeps the gains that hold it closest to vertical';
    $('trainChart').innerHTML = ''; return;
  }
  const { g, start, k, tau, held, before } = trained;
  const trace = gains => { const t = []; simulate(gains, k, tau, SHOWCASE, t); return t.map(p => [p.t, p.th]); };
  $('verdict').textContent = `Upright in ${held} of 200 simulated flights`;
  $('verdictNote').textContent = `Before training: ${before} of 200. The chart is one simulated burn that starts ${says('angle', 5)} off vertical, with a gust at 1.5 s. A real rocket will be harder to hold`;
  // Cut the old gains off at 15°, or a tumbling rocket flattens the line that matters.
  const old = trace(start), out = old.findIndex(p => Math.abs(p[1]) > 15);
  chart($('trainChart'), { series: [{ points: trace(g) }, { points: out < 0 ? old : old.slice(0, out), before: true }], type: 'angle', name: 'Simulated lean from vertical, trained gains against current gains' });
  $('gKp').textContent = fmt(g.kp, 3); $('gKi').textContent = fmt(g.ki, 3); $('gKd').textContent = fmt(g.kd, 3);
}

form.oninput = e => {
  if (e.target.dataset.si !== undefined) readBox(e.target);
  drawSource();
  trained = null; $('sendNote').textContent = ''; drawTraining();
  localStorage.plumb = JSON.stringify(Object.fromEntries(boxes.map(i => [i.name, i.dataset.si])));
};
form.onsubmit = async e => {
  e.preventDefault();
  const v = n => +field[n].dataset.si, tau = v('servo') / 1000, start = { kp: v('kp'), ki: v('ki'), kd: v('kd') };
  const flight = flights.find(f => String(f.id) === field.source.value);
  trained = null; drawTraining(); $('sendNote').textContent = '';
  let k;
  try {
    // Turning per degree of motor angle = thrust × arm ÷ inertia.
    // shortcut: inertia is that of an even rod, learn from a real flight once there is one
    k = flight ? learn(flight.rows, tau).k : v('thrust') * v('arm') / 100 / (v('mass') / 1000 * (v('body') / 100) ** 2 / 12);
    if (!(k > 0)) throw new Error('The rocket turned the wrong way in this flight. Check the motor mount directions in plumb.ino');
  } catch (err) { $('verdict').textContent = 'Cannot train on this'; $('verdictNote').textContent = err.message; return; }
  const controls = [...field].filter(x => !x.disabled);
  controls.forEach(x => { x.disabled = true; });
  try {
    const g = await train(start, k, tau, (n, of) => { $('verdict').textContent = `Training, round ${n} of ${of}`; });
    trained = { g, start, k, tau, held: heldCount(g, k, tau), before: heldCount(start, k, tau), simulated: !!flight?.simulated };
  } finally { controls.forEach(x => { x.disabled = false; }); }
  drawTraining();
  if (trained.simulated) $('sendNote').textContent = 'Learned from a simulated flight, so these gains cannot be sent to a board';
  else if (trained.held < 180) $('sendNote').textContent = 'These gains fall over too often. Check the figures before you fly';
};
$('send').onclick = () => {
  const { kp, ki, kd } = trained.g;
  if (confirm('Replace the gains on the board? Test the motor mount direction with no motor installed before you fly')) send(`G,${kp.toFixed(4)},${ki.toFixed(4)},${kd.toFixed(4)}`);
};
$('testGimbal').onclick = () => { if (confirm('The motor mount will move. Is the motor removed?')) send('T'); };

// ---- Settings

const SETTINGS = { sky: Object.keys(SKIES).map(n => [n, n]), bright: YES_NO, line: YES_NO, swivel: [['Real', 1], ['Doubled', 2]], pace: [['Half', 0.5], ['Normal', 1], ['Double', 2]] };
function choose(el, options, value, pick) { // a row of buttons, one of them pressed
  el.innerHTML = options.map(([name, v]) => `<button class="c" aria-pressed="${v === value}">${name}</button>`).join('');
  options.forEach(([, v], i) => { el.children[i].onclick = () => { pick(v); el.children[i].focus(); }; });
}
function applyView() {
  document.documentElement.dataset.theme = view.bright ? 'light' : 'dark';
  document.body.dataset.line = view.line ? 'on' : 'off';
  Object.assign(scene, { sky: view.sky, swivel: view.swivel });
  scene.restyle();
  for (const [key, options] of Object.entries(SETTINGS)) choose(document.querySelector(`[data-set=${key}]`), options, view[key], v => change({ [key]: v }));
  const uses = s => Object.keys(UNITS).every(type => unit(type) === (SYSTEMS[s][type] || Object.keys(UNITS[type])[0]));
  choose($('systems'), Object.keys(SYSTEMS).map(s => [s, s]), Object.keys(SYSTEMS).find(uses), s => change({ units: SYSTEMS[s] }));
  $('units').innerHTML = Object.keys(UNITS).map(type => `<div class="row"><label for="unit-${type}">${UNIT_NAMES[type]}</label><select id="unit-${type}">${Object.keys(UNITS[type]).map(u => `<option ${u === unit(type) ? 'selected' : ''}>${u}</option>`).join('')}</select></div>`).join('');
  for (const type in UNITS) $(`unit-${type}`).onchange = e => { change({ units: { ...view.units, [type]: e.target.value } }); $(`unit-${type}`).focus(); };
  $('baud').value = view.baud;
  document.querySelectorAll('[data-unit]').forEach(el => { el.textContent = unit(el.dataset.unit); });
  boxes.forEach(showBox); drawBuild(); listFlights(); redraw();
}
function change(part) { Object.assign(view, part); localStorage.view = JSON.stringify(view); applyView(); }
function openSettings(open) {
  document.body.toggleAttribute('data-settings', open); $('gear').setAttribute('aria-expanded', open);
  setTimeout(() => $(open ? 'closeSettings' : 'gear').focus(), 60);
}
$('gear').onclick = () => openSettings(true);
$('closeSettings').onclick = $('shade').onclick = () => openSettings(false);
$('settings').onkeydown = e => { if (e.key === 'Escape') openSettings(false); };
$('baud').onchange = e => change({ baud: e.target.value });
$('restore').onclick = () => change({ ...VIEW, units: {} });

// ---- Page

let turning = 0;
function show(name) { // the words fade, the camera starts to move, then the next view fades in over the same sky
  if (document.body.dataset.view === name) return;
  clearTimeout(turning);
  document.body.dataset.view = name;
  document.querySelectorAll('nav [data-go]').forEach(b => { if (b.dataset.go === (name === 'build' ? 'track' : name)) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  const main = document.querySelector('main');
  main.classList.add('leaving');
  turning = setTimeout(() => {
    document.querySelectorAll('main > section').forEach(s => { s.hidden = s.id !== name; });
    scene.view = name; scene.last = null; hoverX = null; scrollTo(0, 0); redraw();
    main.classList.remove('leaving');
  }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 260);
}
function redraw() { if (!$('track').hidden) drawTrack(); if (!$('analyze').hidden) drawDetail(); if (!$('train').hidden) drawTraining(); }

document.querySelector('nav').onclick = e => { if (e.target.dataset.go) show(e.target.dataset.go); };
$('customize').onclick = () => show('build');
$('built').onclick = () => show('track');
$('connect').onclick = connect;
$('simulate').onclick = simulateFlight;
$('import').onclick = () => $('file').click();
$('file').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try { keep({ id: Date.now(), name: file.name.replace(/\.\w+$/, ''), rows: parseCsv(await file.text()) }); notice = ''; }
  catch (err) { notice = `${file.name}: ${err.message}`; }
};
$('flights').onclick = e => { const b = e.target.closest('button'); if (b) { selected = +b.dataset.id; listFlights(); } };
onresize = redraw;
onbeforeunload = e => { if (current && !simulated) { save(current); e.preventDefault(); } };

try { for (const [n, v] of Object.entries(JSON.parse(localStorage.plumb || '{}'))) if (field[n]?.dataset.si && Number.isFinite(+v)) field[n].dataset.si = v; } catch { /* unreadable settings fall back to defaults */ }
applyView(); drawTraining(); scene.start();
$('customize').hidden = !scene.gl;
store('readonly', s => s.getAll()).then(all => { flights = [...flights, ...all.reverse()]; listFlights(); }).catch(e => { notice = `Saved flights cannot be opened: ${e.message}`; });
navigator.storage?.persist?.();
setInterval(() => { drawStatus(); if (!$('track').hidden && (timer || port)) drawTrack(); }, 100);
