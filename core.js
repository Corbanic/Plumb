// Flight maths. No page access here, so test.html can run it on its own.
// Row: t ms, alt m, acc m/s² along the body (9.8 at rest), pitch/yaw and gimbal_p/gimbal_y in degrees.
const COLS = ['t', 'alt', 'acc', 'pitch', 'yaw', 'gimbal_p', 'gimbal_y'];
const GIMBAL_LIMIT = 5; // degrees, matches the BPS.space mount and GIMBAL_MAX in plumb.ino

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function headerOf(line) {
  const h = line.trim().toLowerCase().split(',').map(s => s.trim());
  return h.includes('t') && h.includes('alt') ? h : null;
}

// A line may end in "*" and the XOR of everything before it, as two hex digits. Returns null if they disagree.
const checksum = s => [...s].reduce((x, c) => x ^ c.charCodeAt(0), 0).toString(16).toUpperCase().padStart(2, '0');
function unseal(line) {
  const i = line.lastIndexOf('*');
  return i < 0 ? line : line.slice(i + 1).toUpperCase() === checksum(line.slice(0, i)) ? line.slice(0, i) : null;
}

// Returns null for anything damaged, which is normal over radio.
function parseRow(line, header = COLS) {
  const p = line.trim().split(',');
  if (p.length !== header.length) return null;
  const r = {};
  for (const c of COLS) {
    const i = header.indexOf(c);
    r[c] = i < 0 || p[i].trim() === '' ? NaN : Number(p[i]);
    if (i >= 0 && p[i].trim() !== '' && !Number.isFinite(r[c])) return null;
  }
  if (!(r.t >= 0) || !(Math.abs(r.alt) < 50000)) return null;
  if (Math.abs(r.pitch) > 180 || Math.abs(r.yaw) > 180) return null;
  return r;
}

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim() && l[0] !== '#');
  const header = lines.length ? headerOf(lines[0]) : null;
  if (!header) throw new Error('The first line must name the columns, including t and alt');
  const rows = [];
  for (const l of lines.slice(1)) {
    const r = parseRow(l, header);
    if (r && (!rows.length || r.t > rows.at(-1).t)) rows.push(r);
  }
  if (rows.length < 10) throw new Error('Fewer than 10 readable rows in this file');
  if ((rows.at(-1).t - rows[0].t) / rows.length < 1) throw new Error('Column t looks like seconds. It must be milliseconds');
  return rows;
}

const toCsv = rows => [COLS.join(','), ...rows.map(r => COLS.map(c => Number.isFinite(r[c]) ? r[c] : '').join(','))].join('\n');

function analyze(rows) {
  const n = rows.length;
  const out = { vel: [], base: 0, launch: -1, burnout: -1, apogee: -1, landed: -1, phase: 'Pad' };
  if (!n) return out;
  const first = rows.slice(0, 10);
  out.base = first.reduce((s, r) => s + r.alt, 0) / first.length;

  const va = [0], ha = [0], sharpen = []; // speed and height from the accelerometer alone, which drift
  for (let i = 1; i < n; i++) {
    const dt = (rows[i].t - rows[i - 1].t) / 1000;
    va.push(va[i - 1] + ((rows[i].acc + rows[i - 1].acc) / 2 - 9.81) * dt);
    ha.push(ha[i - 1] + (va[i] + va[i - 1]) / 2 * dt);
  }
  for (let i = 0, a = 0, b = 0; i < n; i++) { // slope over half a second, to calm barometer noise
    while (rows[a].t < rows[i].t - 250) a++;
    while (b < n - 1 && rows[b + 1].t <= rows[i].t + 250) b++;
    out.vel.push(b > a ? (rows[b].alt - rows[a].alt) / (rows[b].t - rows[a].t) * 1000 : 0);
    sharpen.push(b > a ? va[i] - (ha[b] - ha[a]) / (rows[b].t - rows[a].t) * 1000 : 0);
  }

  // Height and speed together, so carrying the rocket upstairs is not a launch.
  let i = rows.findIndex((r, j) => r.alt - out.base > 3 && out.vel[j] > 5);
  if (i < 0) return out;
  while (i > 0 && rows[i].alt - out.base > 0.5) i--;
  while (i > 0 && rows[i - 1].acc > 12) i--; // thrust shows before height does
  out.launch = out.apogee = i;
  for (let j = i; j < n; j++) if (rows[j].alt > rows[out.apogee].alt) out.apogee = j;
  // Half a second of smoothing rounds off the peak speed, so put back what the accelerometer saw inside that window.
  for (let j = i; j <= out.apogee; j++) if (Number.isFinite(sharpen[j])) out.vel[j] += sharpen[j];
  for (let j = i + 1; j + 2 < n && j < out.apogee; j++)
    if (rows[j].acc < 5 && rows[j + 1].acc < 5 && rows[j + 2].acc < 5) { out.burnout = j; break; }

  for (let j = out.apogee; j < n && rows[n - 1].t - rows[j].t >= 3000; j++) {
    // Still for 3 s: the first and last second average the same height, however noisy each reading is.
    let s1 = 0, n1 = 0, s3 = 0, n3 = 0;
    for (let m = j; m < n && rows[m].t - rows[j].t <= 3000; m++) {
      const dt = rows[m].t - rows[j].t;
      if (dt <= 1000) { s1 += rows[m].alt; n1++; } else if (dt >= 2000) { s3 += rows[m].alt; n3++; }
    }
    if (n3 && Math.abs(s1 / n1 - s3 / n3) < 1) {
      while (rows[j].alt > s3 / n3 + 0.5) j++; // the window opens during the last metre of the fall
      out.landed = j; break;
    }
  }
  out.phase = out.landed >= 0 ? 'Landed'
    : rows[n - 1].alt < rows[out.apogee].alt - 2 ? 'Descent'
    : out.burnout >= 0 ? 'Coast' : 'Boost';
  return out;
}

function summary(rows, a) {
  if (a.launch < 0) return null;
  const secs = (i, j) => i < 0 || j < 0 ? NaN : (rows[j].t - rows[i].t) / 1000;
  const max = (i, j, f) => { let m = NaN; for (; i <= j; i++) { const v = f(i); if (!(v <= m) && Number.isFinite(v)) m = v; } return m; };
  const end = a.burnout < 0 ? a.apogee : a.burnout;
  return {
    apogee: rows[a.apogee].alt - a.base,
    speed: max(a.launch, a.apogee, i => a.vel[i]),
    load: max(a.launch, end, i => rows[i].acc) / 9.81,
    burn: secs(a.launch, a.burnout),
    tilt: max(a.launch, end, i => Math.hypot(rows[i].pitch, rows[i].yaw)),
    descent: a.landed < 0 ? NaN : (rows[a.apogee].alt - rows[a.landed].alt) / secs(a.apogee, a.landed),
    time: secs(a.launch, a.landed),
  };
}

// A straight-up flight from figures known before launch. Returned as rows, so it is measured exactly like a real one.
// shortcut: steady thrust, steady drag coefficient and no wind, use the motor's thrust curve if errors stay above 10%
function predict({ thrust, mass, fuel, burn, diameter, cd, chute }, ground = 0) {
  if (!(thrust > mass / 1000 * 9.81 && fuel < mass && burn > 0 && chute > 0)) return null;
  const area = Math.PI * (diameter / 2000) ** 2, dt = 0.002, rows = [];
  let h = 0, v = 0, rest = 0;
  for (let i = 0; i < 1e6 && rest < 2500; i++) { // 5 s on the ground
    const t = i * dt - 1, m = (mass - fuel * clamp(t / burn, 0, 1)) / 1000;
    let acc = 9.81;
    if (rest) rest++;
    else if (t >= 0) {
      const air = 1.225 * Math.exp(-(ground + h) / 8500);
      acc = (t < burn ? thrust / m : 0) - air * cd * area * v * Math.abs(v) / 2 / m;
      v += (acc - 9.81) * dt;
      if (v < -chute) { v = -chute; acc = 9.81; }
      h += v * dt;
      if (h <= 0 && t > burn) { h = v = 0; rest = 1; }
    }
    if (i % 10 === 0) rows.push({ t: i * 2, alt: ground + h, acc, pitch: NaN, yaw: NaN, gimbal_p: NaN, gimbal_y: NaN });
  }
  return rows;
}

// Learns k in: angular acceleration = k × gimbal angle, from the powered part of a flight.
// Uses the exact integral form, θ(t+h) − 2θ(t) + θ(t−h) = k ∫(h−|s|) δ(t+s) ds,
// because differentiating noisy angles twice would bury the signal.
// shortcut: ignores fin forces and assumes one k for the whole burn, upgrade if R² stays low on clean logs
function learn(rows, tau) {
  const a = analyze(rows);
  if (a.launch < 0) throw new Error('No launch found in this flight');
  // Only the first 1.2 s, while the rocket corrects its launch lean. After that gusts drive the gimbal.
  const seg = rows.slice(a.launch, (a.burnout < 0 ? a.apogee : a.burnout) + 1).filter(r => r.t <= rows[a.launch].t + 1200);
  const dt = 0.02, m = 8, h = m * dt;
  let sxx = 0, sxy = 0, syy = 0, count = 0;
  for (const [ang, gim] of [['pitch', 'gimbal_p'], ['yaw', 'gimbal_y']]) {
    const s = seg.filter(r => Number.isFinite(r[ang]) && Number.isFinite(r[gim]));
    if (s.length < 10) continue;
    const th = [], de = [];
    for (let t = s[0].t, i = 0, lag = 0; t <= s.at(-1).t; t += dt * 1000) {
      while (i < s.length - 2 && s[i + 1].t < t) i++;
      const f = (t - s[i].t) / (s[i + 1].t - s[i].t), mix = c => s[i][c] + f * (s[i + 1][c] - s[i][c]);
      th.push(mix(ang)); de.push(lag); // pushed before the update, which gives the 20 ms servo delay
      lag += (mix(gim) - lag) * (1 - Math.exp(-dt / tau));
    }
    const xs = [], ys = [];
    for (let i = m; i + m < th.length; i++) {
      let x = 0;
      for (let j = -m; j <= m; j++) x += (h - Math.abs(j) * dt) * de[i + j] * dt;
      xs.push(x); ys.push(th[i + m] - 2 * th[i] + th[i - m]);
    }
    if (!xs.length) continue;
    const mx = xs.reduce((p, c) => p + c) / xs.length, my = ys.reduce((p, c) => p + c) / ys.length;
    xs.forEach((x, i) => { sxx += (x - mx) ** 2; sxy += (x - mx) * (ys[i] - my); syy += (ys[i] - my) ** 2; });
    count += xs.length;
  }
  if (count < 20 || sxx < 1e-9) throw new Error('This flight has too little tilt and gimbal data under power');
  const k = sxy / sxx, r2 = sxy * sxy / (sxx * syy);
  // Gusts make the gimbal fight back, which biases k low and would train gains that are too strong.
  if (r2 < 0.9) throw new Error(`Gimbal motion explains only ${Math.round(r2 * 100)}% of the turning, 90% is needed. Use a calmer flight or the motor figures`);
  return { k, r2 };
}

function rng(seed) { // mulberry32, seeded so every candidate faces the same flights
  return () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const gauss = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

function scenarios(n, seed) {
  const r = rng(seed), pm = x => (2 * r() - 1) * x;
  return Array.from({ length: n }, () => ({
    lean: pm(5), strength: 1 + pm(0.3), offset: pm(1), gust: pm(2), gustAt: 0.5 + 1.5 * r(), noise: 1, seed: r() * 2 ** 31 | 0,
  }));
}
const SHOWCASE = { lean: 5, strength: 1, offset: 0.5, gust: 2, gustAt: 1.5, noise: 0, seed: 1 };

// One axis, 3 s under power. The controller matches control() in plumb.ino.
const SERVO_DELAY = 4; // steps of 5 ms, one 50 Hz servo frame
function simulate(g, k, tau, s, trace) {
  const dt = 0.005, r = rng(s.seed);
  let th = s.lean, w = 0, sum = 0, cmd = 0, de = 0, cost = 0, peak = 0;
  const queue = Array(SERVO_DELAY).fill(0);
  for (let i = 0; i < 600; i++) {
    const t = i * dt;
    if (i % 2 === 0) {
      const mt = th + s.noise * 0.1 * gauss(r), mw = w + s.noise * 0.5 * gauss(r), prev = cmd;
      const raw = -(g.kp * mt + g.ki * sum + g.kd * mw);
      cmd = clamp(raw, -GIMBAL_LIMIT, GIMBAL_LIMIT);
      if (raw === cmd) sum += mt * 0.01;
      cost += 0.5 * (cmd - prev) ** 2;
    }
    queue.push(cmd);
    de += (queue.shift() - de) * (1 - Math.exp(-dt / tau));
    const gust = t >= s.gustAt && t < s.gustAt + 0.3 ? s.gust : 0;
    w += k * (s.strength * de + s.offset + gust) * dt;
    th += w * dt;
    cost += th * th;
    peak = Math.max(peak, Math.abs(th));
    if (trace) trace.push({ t, th, de });
    if (Math.abs(th) > 45) return { cost: cost + (600 - i) * 2025, held: false };
  }
  return { cost, held: peak < 15 && Math.abs(th) < 5 };
}

const heldCount = (g, k, tau) => scenarios(200, 999).filter(s => simulate(g, k, tau, s).held).length;

// Cross-entropy search: sample gains, keep the best, narrow around them, repeat.
async function train(start, k, tau, onStep, generations = 30) {
  const set = scenarios(16, 7), r = rng(42), names = ['kp', 'ki', 'kd'];
  const score = g => set.reduce((c, s) => c + simulate(g, k, tau, s).cost, 0);
  let best = { ...start }, bestCost = score(start);
  let mean = names.map(n => Math.log(clamp(start[n], 0.01, 10))), sd = [1, 1, 1];
  for (let gen = 1; gen <= generations; gen++) {
    const pop = Array.from({ length: 40 }, () => {
      const x = mean.map((m, i) => clamp(m + sd[i] * gauss(r), Math.log(0.001), Math.log(10)));
      const g = Object.fromEntries(names.map((n, i) => [n, Math.exp(x[i])]));
      return { x, g, c: score(g) };
    }).sort((a, b) => a.c - b.c);
    if (pop[0].c < bestCost) { best = pop[0].g; bestCost = pop[0].c; }
    const top = pop.slice(0, 8);
    mean = mean.map((_, i) => top.reduce((s, p) => s + p.x[i], 0) / 8);
    sd = mean.map((m, i) => Math.sqrt(top.reduce((s, p) => s + (p.x[i] - m) ** 2, 0) / 8) + 0.02);
    onStep(gen, generations, best);
    await new Promise(res => setTimeout(res));
  }
  return best;
}

// Simulated telemetry, 20 rows a second, in the same text format a board sends.
// Without a parachute it turns over after the highest point, falls nose first and ends up on its side.
function demoFlight({ k = 150, tau = 0.04, g = { kp: 0.3, ki: 0.1, kd: 0.06 }, seed = 5, gust = 0.15, chute = true } = {}) {
  const r = rng(seed), lines = [], dt = 0.005;
  let alt = 0, v = 0, down = false;
  const ax = [{ th: 4, off: 0.6 }, { th: -3, off: -0.4 }].map(a => ({ ...a, w: 0, sum: 0, cmd: 0, de: 0, gust: 0, queue: Array(SERVO_DELAY).fill(0) }));
  for (let i = 0; i < 38 / dt; i++) {
    const t = i * dt - 3, burn = t >= 0 && t < 3.4;
    down ||= t > 0 && alt <= 0 && v < 0;
    let acc = burn ? 18 : t < 0 || down ? 9.81 : -0.004 * v * Math.abs(v);
    if (chute && !burn && t > 0 && v < -5) acc = 9.81;
    if (down) { alt = 0; v = 0; } else if (t >= 0) { v += (acc - 9.81) * dt; alt += v * dt; }
    for (const a of ax) {
      const turned = chute || a !== ax[0] || v >= 0 && !down ? 0 : down ? 90 : 170;
      if (burn) {
        if (i % 2 === 0) {
          const raw = -(g.kp * a.th + g.ki * a.sum + g.kd * a.w);
          a.cmd = clamp(raw, -GIMBAL_LIMIT, GIMBAL_LIMIT);
          if (raw === a.cmd) a.sum += a.th * 0.01;
        }
        if (i % 80 === 0) a.gust = gust * gauss(r);
        a.queue.push(a.cmd);
        a.de += (a.queue.shift() - a.de) * (1 - Math.exp(-dt / tau));
        a.w += k * (a.de + a.off + a.gust) * dt;
      } else { a.cmd = 0; a.w = t < 0 || (down && !turned) ? 0 : a.w + (-4 * (a.th - turned) - (turned ? 4 : 1.2) * a.w) * dt; }
      a.th += a.w * dt;
    }
    if (i % 10 === 0) lines.push([i * 5, (alt + 0.15 * gauss(r)).toFixed(1), (acc + 0.2 * gauss(r)).toFixed(1),
      ...ax.map(a => (a.th + 0.05 * gauss(r)).toFixed(2)), ...ax.map(a => a.cmd.toFixed(2))].join(','));
  }
  return lines;
}
