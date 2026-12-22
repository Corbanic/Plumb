const $ = id => document.getElementById(id);
const fmt = (v, d = 0) => Number.isFinite(v) ? v.toFixed(d).replace(/^-(0(\.0+)?)$/, '$1') : '–';
const esc = s => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt()};`);
const form = document.forms[0], field = form.elements;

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
    current = { id: at.getTime(), simulated, name: `${simulated ? 'Simulated' : 'Flight'}, ${at.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`, rows, rocket: simulated ? DEMO_ROCKET : currentRocket() };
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
  if (!navigator.serial) { notice = 'This browser has no USB serial access. Open Plumb with Plumb.cmd'; return; }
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
  const lines = demoFlight({ gust: 0, seed: Date.now() % 1000 }), t0 = performance.now();
  let i = 0;
  timer = setInterval(() => {
    while (i < lines.length && i * 50 <= performance.now() - t0) feed(lines[i++]);
    if (i >= lines.length) stopSimulation();
  }, 50);
}

// ---- Charts

function ticks(lo, hi, n) {
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].find(m => m * p >= raw) * p, out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step / 1e6; v += step) out.push(+v.toPrecision(10));
  return out;
}

let hoverX = null;
// series: [{ points: [[x, y]], before }], x in seconds. The first series is the one read out on hover.
function chart(el, { series, events = [], unit, name, xMin = 0, minTop = 1, digits = 0 }) {
  const W = el.clientWidth, H = el.clientHeight, L = 40, R = 12, T = events.length ? 48 : 12, B = 24;
  if (!W) return;
  let x0 = xMin, x1 = xMin + 1, y0 = 0, y1 = minTop;
  for (const s of series) for (const [x, y] of s.points) if (Number.isFinite(y)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  y1 += (y1 - y0) * 0.04;
  const X = x => L + (x - x0) / (x1 - x0) * (W - L - R), Y = y => H - B - (y - y0) / (y1 - y0) * (H - T - B);
  let svg = '';
  for (const v of ticks(y0, y1, H > 240 ? 5 : 3)) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end">${v}</text>`;
  for (const v of ticks(x0, x1, W / 90)) svg += `<text x="${X(v)}" y="${H - 4}" text-anchor="middle">${v} s</text>`;
  let lastX = -99, row = 0;
  for (const [x, label] of events) {
    row = X(x) - lastX < 72 ? row + 1 : 0; lastX = X(x);
    const end = lastX > W - 72;
    svg += `<line x1="${lastX}" x2="${lastX}" y1="${row * 16 + 4}" y2="${H - B}" stroke="var(--muted)" stroke-opacity=".5"/><text x="${lastX + (end ? -6 : 6)}" y="${row * 16 + 12}" text-anchor="${end ? 'end' : 'start'}">${label}</text>`;
  }
  for (const s of [...series].reverse()) {
    let d = '', pen = 'M';
    for (const [x, y] of s.points) if (Number.isFinite(y)) { d += `${pen}${X(x).toFixed(1)} ${Y(y).toFixed(1)}`; pen = 'L'; }
    svg += `<path d="${d}" fill="none" stroke-width="2" stroke-linejoin="round" ${s.before ? 'stroke="var(--muted)" stroke-dasharray="6 4"' : 'stroke="var(--accent)"'}/>`;
  }
  el.innerHTML = `<svg role="img" aria-label="${esc(name)}">${svg}<g class="cursor"></g></svg><div class="tip" hidden></div>`;
  const pts = series[0].points;
  el.cursor = () => {
    const g = el.querySelector('.cursor'), tip = el.querySelector('.tip');
    if (!tip) return; // the chart was cleared
    tip.hidden = hoverX === null || !pts.length || hoverX > pts.at(-1)[0] + 0.1; g.innerHTML = '';
    if (tip.hidden) return;
    const near = pts.reduce((a, b) => Math.abs(b[0] - hoverX) < Math.abs(a[0] - hoverX) ? b : a), x = X(near[0]);
    g.innerHTML = `<line x1="${x}" x2="${x}" y1="${T - 8}" y2="${H - B}" stroke="var(--ink)"/>` + (Number.isFinite(near[1]) ? `<circle cx="${x}" cy="${Y(near[1])}" r="4" fill="var(--accent)" stroke="var(--card)" stroke-width="2"/>` : '');
    const other = series[1]?.points, o = other?.length && hoverX <= other.at(-1)[0] ? other.reduce((a, b) => Math.abs(b[0] - hoverX) < Math.abs(a[0] - hoverX) ? b : a) : null;
    tip.textContent = `${fmt(near[1], digits)} ${unit}${o ? `, dashed ${fmt(o[1], digits)}` : ''} at ${near[0].toFixed(1)} s`;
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

// Positive lean tips the nose right. Positive motor angle swings the nozzle right, which pushes the nose further right.
function drawRocket(r) {
  const one = (x, label, angle, motor) => `
    <text x="${x}" y="16" text-anchor="middle" font-size="13" fill="var(--ink2)">${label}</text>
    <line x1="${x}" x2="${x}" y1="28" y2="300" stroke="var(--brass)" stroke-width="1.5"/>
    <path d="M${x - 8} 300h16l-3 14-5 14-5-14z" fill="var(--brass)"/>
    <g transform="rotate(${angle || 0} ${x} 160)">
      <g transform="rotate(${-(motor || 0)} ${x} 238)"><path d="M${x - 6} 236h12l4 18h-20z" fill="var(--ink2)"/></g>
      <path d="M${x} 56c10 14 15 28 15 46v136h-30v-136c0-18 5-32 15-46z" fill="var(--card)" stroke="var(--ink)" stroke-width="1.5"/>
      <path d="M${x} 56c10 14 15 28 15 46h-30c0-18 5-32 15-46z" fill="var(--accent)"/>
      <path d="M${x - 15} 200l-14 24v14h14zM${x + 15} 200l14 24v14h-14z" fill="var(--ink)"/>
    </g>`;
  $('rocket').innerHTML = one(76, 'Pitch', r?.pitch, r?.gimbal_p) + one(204, 'Yaw', r?.yaw, r?.gimbal_y);
}

function drawTrack() {
  const { rows: rs, state: a } = shown && state.launch < 0 ? shown : { rows, state };
  const last = rs.at(-1), flown = a.launch >= 0;
  const phases = [...$('phases').children], now = rs.length ? phases.findIndex(li => li.textContent === a.phase) : -1;
  phases.forEach((li, i) => { li.classList.toggle('past', i < now); li.toggleAttribute('aria-current', i === now); });
  $('fAlt').textContent = fmt(last?.alt - a.base);
  $('fMax').textContent = flown ? fmt(rs[a.apogee].alt - a.base) : '–';
  $('fVel').textContent = fmt(a.vel.at(-1));
  $('fAcc').textContent = fmt(last?.acc / 9.81, 1);
  // landed is -1 while flying, which at() reads as the latest row
  $('fTime').textContent = flown ? fmt((rs.at(a.landed).t - rs[a.launch].t) / 1000, 1) : '–';
  for (const [id, key] of [['pitch', 'pitch'], ['yaw', 'yaw'], ['gimbalP', 'gimbal_p'], ['gimbalY', 'gimbal_y']]) $(id).textContent = `${fmt(latest?.[key], 1)}°`;
  drawRocket(latest);
  if (rs.length > 1) chart($('liveChart'), { ...flightSeries(rs, a, r => r.alt - a.base), unit: 'm', digits: 1, name: `Height over time, now ${fmt(last.alt - a.base)} metres`, minTop: 10, xMin: flown ? 0 : -10 });
  else $('liveChart').innerHTML = '<div style="height:100%;display:flex"><p class="empty">Plug in your board and press Connect, or simulate a flight to look around. Flights save themselves when the rocket launches</p></div>';
}

function drawStatus() {
  const age = (performance.now() - lastAt) / 1000;
  $('status').textContent = notice || (timer ? 'Simulated flight'
    : !port ? 'Not connected'
    : latest ? (age > 2 ? `No signal for ${fmt(age)} s` : 'Receiving') + (damaged ? `, ${damaged} damaged rows skipped` : '') + (cardSays && `. ${cardSays}`)
    : performance.now() - openedAt < 6000 ? 'Waiting for data' : boardSays || 'Connected, but nothing readable. Check the baud rate');
  $('connect').textContent = port ? 'Disconnect' : 'Connect';
  $('simulate').textContent = timer ? 'Stop simulation' : 'Simulate a flight';
  $('simulate').disabled = $('baud').disabled = !!port;
  $('testGimbal').disabled = !port;
  $('send').disabled = !port || !trained || trained.simulated;
}

// ---- Analyze

function listFlights() {
  $('flights').innerHTML = flights.map(f => {
    const s = summary(f.rows, analyze(f.rows));
    return `<li><button data-id="${f.id}" ${f.id === selected ? 'aria-current="true"' : ''}>${esc(f.name)}<br><span class="muted">${s ? `${fmt(s.apogee)} m` : 'No launch found'}</span></button></li>`;
  }).join('');
  const was = field.source.value;
  field.source.innerHTML = '<option value="">Motor and rocket figures</option>' + flights.map(f => `<option value="${f.id}">${esc(f.name)}</option>`).join('');
  if (flights.some(f => String(f.id) === was)) field.source.value = was;
  $('motor').hidden = !!field.source.value;
  if (!$('analyze').hidden) drawDetail();
}

// The rocket as it was described before a launch. Each flight keeps its own copy, so later edits do not rewrite old predictions.
const FIGURES = [['thrust', 'Average thrust, N'], ['mass', 'Liftoff mass, g'], ['fuel', 'Propellant, g'], ['burn', 'Burn, s'], ['diameter', 'Diameter, mm'], ['cd', 'Drag coefficient'], ['chute', 'Descent speed, m/s']];
const DEMO_ROCKET = { thrust: 18, mass: 1000, fuel: 60, burn: 3.4, diameter: 74, cd: 0.75, chute: 5 }; // describes demoFlight()
function currentRocket() {
  try { if (localStorage.rocket) return JSON.parse(localStorage.rocket); } catch { /* unreadable settings fall back to defaults */ }
  return { ...DEMO_ROCKET, thrust: +field.thrust.value, mass: +field.mass.value };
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
  const fig = (label, key, d = 0) => {
    const diff = o && 100 * (s[key] - o.s[key]) / o.s[key];
    return `<p>${label}<b>${fmt(s[key], d)}</b>${o ? `<span>${against === 'predict' ? 'Predicted' : 'Other'} ${fmt(o.s[key], d)}${Number.isFinite(diff) ? `, ${diff > 0 ? '+' : ''}${fmt(diff)}%` : ''}</span>` : ''}</p>`;
  };
  $('stats').innerHTML = fig('Highest, m', 'apogee') + fig('Top speed, m/s', 'speed') + fig('Peak load, g', 'load', 1) + fig('Burn, s', 'burn', 1) + fig('Most lean under power, °', 'tilt', 1) + fig('Descent, m/s', 'descent', 1) + fig('Flight time, s', 'time', 1);
  $('altKey').innerHTML = o ? `<span><i></i>${esc(f.name)}</span><span><i class="before"></i>${esc(o.name)}</span>` : '';
  $('cannot').textContent = against && !o ? against === 'predict' ? 'These figures cannot lift off. Thrust must beat the weight, and the propellant must weigh less than the rocket' : 'One of these flights has no launch to compare' : '';
  const dashed = value => o ? [{ points: flightSeries(o.rows, o.a, value(o)).series[0].points, before: true }] : [];
  const height = x => r => r.alt - x.a.base, speed = x => (r, i) => x.a.vel[i], me = { a };
  const main = flightSeries(f.rows, a, height(me));
  chart($('altChart'), { events: main.events, series: [...main.series, ...dashed(height)], unit: 'm', digits: 1, name: `Height over time, highest ${fmt(s.apogee)} metres${o ? `, ${o.name} ${fmt(o.s.apogee)}` : ''}` });
  chart($('speedChart'), { series: [...flightSeries(f.rows, a, speed(me)).series, ...dashed(speed)], unit: 'm/s', digits: 1, name: `Vertical speed over time, top ${fmt(s.speed)} metres a second` });
  const leaning = (rs, x) => { const b = x.launch < 0 ? [] : rs.slice(x.launch, (x.burnout < 0 ? x.apogee : x.burnout) + 1); return b.filter(r => Number.isFinite(lean(r))).map(r => [(r.t - b[0].t) / 1000, lean(r)]); };
  const burn = leaning(f.rows, a), other = o ? leaning(o.rows, o.a) : [];
  if (burn.length) chart($('tiltChart'), { series: [{ points: burn }, ...(other.length ? [{ points: other, before: true }] : [])], unit: '°', digits: 1, name: `Lean while the motor burns, most ${fmt(s.tilt, 1)} degrees` });
  else $('tiltChart').innerHTML = '<p class="note">No lean data in this flight</p>';
}

function drawDetail() {
  const f = flights.find(f => f.id === selected) || flights[0];
  if (!f) { $('detail').innerHTML = '<div class="card"><h1>No flights yet</h1><p class="note">Fly, simulate a flight, or import a CSV file with columns named t (milliseconds) and alt (metres)</p></div>'; return; }
  if (against !== 'predict' && !flights.some(x => x !== f && String(x.id) === against)) against = '';
  const option = (value, label) => `<option value="${value}" ${value === against ? 'selected' : ''}>${esc(label)}</option>`, rocket = f.rocket || currentRocket();
  $('detail').innerHTML = `
    <div class="bar"><h1>${esc(f.name)}</h1>
      <label>Compare with<select id="against">${option('', 'Nothing')}${option('predict', 'Prediction')}${flights.filter(x => x !== f).map(x => option(String(x.id), x.name)).join('')}</select></label>
      <button id="export">Export CSV</button><button id="remove">Delete</button></div>
    <div class="card" id="figures" ${against === 'predict' ? '' : 'hidden'}><h2>Figures behind the prediction</h2>
      <form>${FIGURES.map(([n, label]) => `<label>${label}<input name="${n}" type="number" min="0" step="any" required value="${+rocket[n]}"></label>`).join('')}</form>
      <p class="note">Set these before you fly. New launches save the latest figures with the flight. Changing them afterwards to match is a fit, not a prediction</p></div>
    <p class="note" id="cannot" role="status"></p>
    <div class="card figures" id="stats"></div>
    <div class="card"><h2>Height, m</h2><div class="key" id="altKey"></div><div class="chart" id="altChart"></div></div>
    <div class="pair"><div class="card"><h2>Speed up and down, m/s</h2><div class="chart" id="speedChart"></div></div>
    <div class="card"><h2>Lean under power, °</h2><div class="chart" id="tiltChart"></div></div></div>`;
  drawComparison(f);
  $('against').onchange = e => { against = e.target.value; $('figures').hidden = against !== 'predict'; drawComparison(f); };
  const inputs = $('figures').querySelector('form');
  inputs.onsubmit = e => e.preventDefault();
  inputs.onchange = () => {
    if (!inputs.reportValidity()) return;
    f.rocket = Object.fromEntries(FIGURES.map(([n]) => [n, +inputs.elements[n].value]));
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

let trained = null;
function drawTraining() {
  $('key').hidden = $('gains').hidden = !trained;
  if (!trained) {
    $('verdict').textContent = 'Not trained yet';
    $('verdictNote').textContent = 'Training flies your rocket thousands of times in simulation, with gusts and a crooked motor, and keeps the gains that hold it closest to vertical';
    $('trainChart').innerHTML = ''; return;
  }
  const { g, start, k, tau, held, before } = trained;
  const trace = gains => { const t = []; simulate(gains, k, tau, SHOWCASE, t); return t.map(p => [p.t, p.th]); };
  $('verdict').textContent = `Upright in ${held} of 200 simulated flights`;
  $('verdictNote').textContent = `Before training: ${before} of 200. The chart is one simulated burn that starts 5° off vertical, with a gust at 1.5 s. A real rocket will be harder to hold`;
  // Cut the old gains off at 15°, or a tumbling rocket flattens the line that matters.
  const old = trace(start), out = old.findIndex(p => Math.abs(p[1]) > 15);
  chart($('trainChart'), { series: [{ points: trace(g) }, { points: out < 0 ? old : old.slice(0, out), before: true }], unit: '°', digits: 1, name: 'Simulated lean from vertical, trained gains against current gains' });
  $('gKp').textContent = fmt(g.kp, 3); $('gKi').textContent = fmt(g.ki, 3); $('gKd').textContent = fmt(g.kd, 3);
}

form.oninput = () => {
  $('motor').hidden = !!field.source.value;
  trained = null; $('sendNote').textContent = ''; drawTraining();
  localStorage.plumb = JSON.stringify(Object.fromEntries([...new FormData(form)].filter(([n]) => n !== 'source')));
};
form.onsubmit = async e => {
  e.preventDefault();
  const v = n => +field[n].value, tau = v('servo') / 1000, start = { kp: v('kp'), ki: v('ki'), kd: v('kd') };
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

// ---- Page

function show(view) {
  document.querySelectorAll('[data-view]').forEach(b => { if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  document.querySelectorAll('main > section').forEach(s => { s.hidden = s.id !== view; });
  hoverX = null; redraw();
}
function redraw() { if (!$('track').hidden) drawTrack(); if (!$('analyze').hidden) drawDetail(); if (!$('train').hidden) drawTraining(); }

document.querySelector('nav').onclick = e => { if (e.target.dataset.view) show(e.target.dataset.view); };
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
function setTheme(t) { document.documentElement.dataset.theme = localStorage.theme = t; $('theme').textContent = t === 'light' ? 'Dark screen' : 'Light screen'; }
$('theme').onclick = () => setTheme(localStorage.theme === 'light' ? 'dark' : 'light');
setTheme(localStorage.theme === 'light' ? 'light' : 'dark');
onresize = redraw;
onbeforeunload = e => { if (current && !simulated) { save(current); e.preventDefault(); } };

try { for (const [n, v] of Object.entries(JSON.parse(localStorage.plumb || '{}'))) if (field[n]) field[n].value = v; } catch { /* unreadable settings fall back to defaults */ }
store('readonly', s => s.getAll()).then(all => { flights = [...flights, ...all.reverse()]; listFlights(); }).catch(e => { notice = `Saved flights cannot be opened: ${e.message}`; });
navigator.storage?.persist?.();
drawTraining(); drawTrack();
setInterval(() => { drawStatus(); if (!$('track').hidden && (timer || port)) drawTrack(); }, 100);
