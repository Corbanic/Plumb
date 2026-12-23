// The picture behind the numbers: the launch site, the light at each time of day, and the 3D rocket.
// Only draws what app.js tells it. The rocket is built from a few sizes in cm and drawn with WebGL, no library.
const LOOK = { name: 'PLUMB.', nose: 'Curved', fins: 4, tvc: true, chute: true, length: 100, width: 10, finSize: 0.9, body: '#f2f3f4', trim: '#98a1aa' };
const NOSES = { Pointed: s => s, Curved: s => 1 - (1 - s) ** 2, Round: s => Math.sqrt(1 - (1 - s) ** 2) };
const COLORS = [['White', '#f2f3f4'], ['Black', '#1b2026'], ['Red', '#c8102e'], ['Orange', '#f26a1b'], ['Blue', '#1f5fbf'], ['Silver', '#98a1aa']];
const rgb = c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255);
function mesh(r) {
  const out = [], R = r.width / 2, L = r.length, noseL = r.width * 2.6, dark = [0.2, 0.22, 0.25];
  const tri = (...v) => v.forEach(p => out.push(...p));
  const quad = (a, b, c, d) => tri(a, b, c, a, c, d);
  // A solid of revolution between two distances from the tip.
  const lathe = (rad, from, to, steps, color, tag = -1) => {
    const at = (i, k) => {
      const d = from + (to - from) * i / steps, a = k / 64 * 2 * Math.PI, e = (to - from) / steps / 50;
      const slope = (rad(Math.min(to, d + e)) - rad(Math.max(from, d - e))) / (Math.min(to, d + e) - Math.max(from, d - e)), n = Math.hypot(1, slope);
      return [Math.cos(a) * rad(d), L / 2 - d, Math.sin(a) * rad(d), Math.cos(a) / n, slope / n, Math.sin(a) / n, color ? tag : 1 - k / 64, d / L, ...(color || dark)];
    };
    for (let i = 0; i < steps; i++) for (let k = 0; k < 64; k++) quad(at(i, k), at(i + 1, k), at(i + 1, k + 1), at(i, k + 1));
  };
  lathe(d => R * NOSES[r.nose](d / noseL), 0, noseL, 32);
  lathe(() => R, noseL, L, 1);
  lathe(d => R * (1 - (d - L) / 0.01), L, L + 0.01, 1, dark);
  // Tag -2 marks the parts that swivel with the motor.
  {
    const len = r.width * (r.tvc ? 0.6 : 0.3);
    lathe(d => r.width * (0.17 + 0.17 * ((d - L) / len) ** 1.6), L, L + len, 12, [0.42, 0.45, 0.49], -2);
    if (r.tvc) lathe(() => r.width * 0.25, L + r.width * 0.05, L + r.width * 0.13, 1, [0.72, 0.75, 0.78], -2);
  }
  const span = r.finSize * r.width, root = r.finSize * r.width * 2, th = r.width * 0.03, trim = rgb(r.trim), y0 = -L / 2;
  const shape = [[R * 0.97, y0 + root], [R + span, y0 + root * 0.35], [R + span, y0 - root * 0.12], [R * 0.97, y0]];
  for (let f = 0; f < r.fins; f++) {
    const a = f / r.fins * 2 * Math.PI, c = Math.cos(a), s = Math.sin(a);
    const v = ([x, y], z, nx, ny, nz) => [x * c - z * s, y, x * s + z * c, nx * c - nz * s, ny, nx * s + nz * c, -1, 0, ...trim];
    for (const z of [th, -th]) quad(...shape.map(p => v(p, z, 0, 0, Math.sign(z))));
    shape.forEach((p, i) => { const q = shape[(i + 1) % 4], l = Math.hypot(q[0] - p[0], q[1] - p[1]), nx = -(q[1] - p[1]) / l, ny = (q[0] - p[0]) / l; quad(v(p, th, nx, ny, 0), v(q, th, nx, ny, 0), v(q, -th, nx, ny, 0), v(p, -th, nx, ny, 0)); });
  }
  return new Float32Array(out);
}
function paint(r) {
  const c = document.createElement('canvas'), g = c.getContext('2d'), round = Math.PI * r.width, noseL = r.width * 2.6;
  c.width = 512; c.height = 2048;
  g.scale(512 / round, 2048 / r.length); // from here on, 1 unit is 1 cm
  g.fillStyle = r.body; g.fillRect(0, 0, round, r.length);
  g.fillStyle = r.trim; g.fillRect(0, 0, round, noseL); g.fillRect(0, r.length - r.width * 0.35, round, r.width * 0.35);
  g.fillRect(0, noseL + r.width * 0.3, round, r.width * 0.12);
  const [R, G, B] = rgb(r.body);
  g.fillStyle = R * 0.3 + G * 0.59 + B * 0.11 > 0.5 ? '#14191e' : '#fff';
  g.font = `600 ${r.width * 0.5}px Bahnschrift, 'DIN Alternate', system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (const u of [0.125, 0.625]) { g.save(); g.translate(u * round, noseL + (r.length - noseL) * 0.33); g.rotate(-Math.PI / 2); g.fillText(r.name, 0, 0, (r.length - noseL) * 0.36); g.restore(); }
  return c;
}
function renderer() {
  const canvas = document.createElement('canvas'), gl = canvas.getContext('webgl', { alpha: true, antialias: true, preserveDrawingBuffer: true });
  if (!gl) return null;
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, `attribute vec3 p,n,c;attribute vec2 u;uniform vec4 view;uniform vec4 lens;uniform vec2 swing;varying vec3 N,C,P,O;varying vec2 U;
    vec3 turn(vec3 v){float a=cos(view.x),b=sin(view.x),d=cos(view.y),e=sin(view.y);v=vec3(v.x*a+v.z*b,v.y,v.z*a-v.x*b);return vec3(v.x,v.y*d-v.z*e,v.y*e+v.z*d);}
    void main(){vec3 m=p;if(u.x<-1.5)m.xz+=(lens.z-p.y)*swing;vec3 q=turn(m);N=turn(n);O=n;P=p;C=c;U=u;float w=1.-q.z*lens.y;gl_Position=vec4(q.x*view.z/lens.x,q.y*view.z,-q.z*.005*w,w);}`],
  [gl.FRAGMENT_SHADER, `precision highp float;varying vec3 N,C,P,O;varying vec2 U;uniform sampler2D skin;uniform vec3 sun,sunAt,sunColor,skyColor,fillColor;uniform vec4 fin;uniform vec3 hull;
    float shade(){
      float dark=0.;vec2 d=sunAt.xz;float t=-dot(P.xz,d)/max(dot(d,d),1e-4),y=P.y+t*sunAt.y;
      if(t>0.)dark=(1.-smoothstep(hull.x*.9,hull.x*1.02,length(P.xz+t*d)))*step(abs(y),hull.y);
      for(int i=0;i<4;i++){
        if(float(i)>=fin.w)break;
        float a=float(i)/fin.w*6.2831853;vec2 along=vec2(cos(a),sin(a)),across=vec2(-along.y,along.x);
        float facing=dot(sunAt.xz,across);if(abs(facing)<1e-3)continue;
        float k=-dot(P.xz,across)/facing;if(k<hull.x*.02)continue;
        vec3 q=P+k*sunAt;float f=(dot(q.xz,along)-fin.x)/fin.y,top=mix(-hull.y+fin.z,-hull.y+fin.z*.35,f),low=mix(-hull.y,-hull.y-fin.z*.12,f),e=.12+k*.03;
        dark=max(dark,smoothstep(-e/fin.y,e/fin.y,f)*(1.-smoothstep(1.-e/fin.y,1.+e/fin.y,f))*smoothstep(low-e,low+e,q.y)*(1.-smoothstep(top-e,top+e,q.y)));
      }
      return 1.-dark;}
    void main(){vec3 n=normalize(N),b=U.x<-.5?C:texture2D(skin,U).rgb;float lit=shade(),key=max(dot(n,sun),0.)*lit;
    vec3 fill=normalize(vec3(-sun.x,.15,.6));float shine=pow(max(dot(reflect(-sun,n),vec3(0,0,1)),0.),26.)*lit,rim=pow(1.-abs(n.z),3.);
    vec3 light=skyColor*(.8+.35*n.y)+sunColor*key+fillColor*max(dot(n,fill),0.);
    gl_FragColor=vec4(b*light+sunColor*shine*.28+rim*skyColor*.55,1.);}`]]) {
    const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(prog, sh);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog); gl.enable(gl.DEPTH_TEST);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  [['p', 3, 0], ['n', 3, 3], ['u', 2, 6], ['c', 3, 8]].forEach(([name, size, at]) => { const i = gl.getAttribLocation(prog, name); gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, size, gl.FLOAT, false, 44, at * 4); });
  const at = name => gl.getUniformLocation(prog, name), view = at('view'), lens = at('lens');
  let shape;
  let count = 0;
  return {
    canvas,
    load(r) {
      shape = r;
      const m = mesh(r); count = m.length / 11; gl.bufferData(gl.ARRAY_BUFFER, m, gl.STATIC_DRAW);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, paint(r)); gl.generateMipmap(gl.TEXTURE_2D);
    },
    // from: where the light comes from, as seen on screen. motor: how far the nozzle leans right and toward the viewer, in degrees.
    draw(w, h, { yaw, pitch, scale, depth = 0, light, from = light.from, motor = [0, 0] }) {
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniform4f(view, yaw, pitch, scale, 0); gl.uniform4f(lens, w / h, depth, -shape.length / 2, 0);
      const [mx, mz] = motor.map(m => Math.tan(m * Math.PI / 180)); gl.uniform2f(at('swing'), mx * Math.cos(yaw) - mz * Math.sin(yaw), mx * Math.sin(yaw) + mz * Math.cos(yaw));
      // The sun stays put while the rocket turns, so shadows need its direction as the rocket sees it.
      const l = Math.hypot(...from), [x, y, z] = from.map(v => v / l), a = Math.cos(yaw), b = Math.sin(yaw), d = Math.cos(pitch), e = Math.sin(pitch), z1 = z * d - y * e;
      gl.uniform3f(at('sun'), x, y, z); gl.uniform3f(at('sunAt'), x * a - z1 * b, y * d + z * e, x * b + z1 * a);
      gl.uniform3f(at('sunColor'), ...light.sun); gl.uniform3f(at('skyColor'), ...light.sky); gl.uniform3f(at('fillColor'), ...light.fill);
      const R = shape.width / 2; gl.uniform3f(at('hull'), R, shape.length / 2, 0); gl.uniform4f(at('fin'), R * 0.97, R * 0.03 + shape.finSize * shape.width, shape.finSize * shape.width * 2, shape.fins); gl.drawArrays(gl.TRIANGLES, 0, count);
    },
  };
}

// ---- Times of day. light: where it comes from and its colors, for the 3D model. cast: how far shadows lean and reach, and how dark.
const SKIES = {
  Dawn: { top: '#0c1733', back: '#6b5676', mid: '#3b3552', ground: '#2c2836', sun: [1180, 505], disc: '#ffe3b8', halo: 0.9, stars: 0.25, beam: 0.6, light: { from: [0.9, 0.16, 0.42], sun: [1.02, 0.68, 0.6], sky: [0.23, 0.21, 0.33], fill: [0.08, 0.09, 0.16] }, cast: [1.15, 0.25, 0.68], cast2: [1.15, 0.25, 0], wash: ['#e8b6a8', 0.2] },
  Day: { top: '#0e3f80', back: '#7ea3c0', mid: '#4c7189', ground: '#4d5c48', sun: [1180, 190], disc: '#fffbea', halo: 1, stars: 0, beam: 0, light: { from: [0.66, 0.6, 0.5], sun: [1.02, 1, 0.94], sky: [0.29, 0.34, 0.41], fill: [0.1, 0.12, 0.15] }, cast: [0.5, 0.2, 0.66], cast2: [0.5, 0.2, 0], wash: ['#dfe4e6', 0.5] },
  Sunset: { top: '#0a0c1f', back: '#7b4356', mid: '#432b45', ground: '#3b2630', sun: [1180, 520], disc: '#ffd694', halo: 1, stars: 0.3, beam: 0.6, light: { from: [0.9, 0.14, 0.42], sun: [1.15, 0.66, 0.36], sky: [0.25, 0.18, 0.25], fill: [0.1, 0.08, 0.14] }, cast: [1.25, 0.25, 0.75], cast2: [1.25, 0.25, 0], wash: ['#f0a070', 0.24] },
  Night: { top: '#010204', back: '#1b2f42', mid: '#101f2e', ground: '#0d151d', sun: [1180, 180], disc: '#e6edf5', halo: 0.35, stars: 0.75, beam: 1, light: { from: [0.74, -0.22, 0.6], sun: [0.66, 0.72, 0.8], sky: [0.11, 0.14, 0.19], fill: [0.5, 0.55, 0.62] }, cast: [0.75, 0.2, 0.5], cast2: [-0.75, 0.2, 0.5], wash: ['#aebccb', 0.12] },
};

// ---- The scene. app.js sets `wanted`, and the drawing glides toward it so 20 rows a second look smooth.
const scene = {
  look: { ...LOOK }, sky: 'Night', swivel: 2, view: 'track', gl: null,
  wanted: { height: 0, pitch: 0, yaw: 0, motor: [0, 0], burning: false, falling: false, landed: false, flown: false },
  seen: { height: 0, pitch: 0, yaw: 0, mx: 0, my: 0, arm: 1, open: 0, rest: 0 },

  start() {
    this.gl = renderer();
    document.getElementById('flat').toggleAttribute('hidden', !!this.gl);
    this.restyle();
    let last = performance.now();
    const frame = now => {
      requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      if (this.view === 'track') this.launchSite(now, dt); else if (this.view === 'build') this.model(now);
    };
    requestAnimationFrame(frame);
  },

  // Call after changing the look or the sky.
  restyle() {
    const s = SKIES[this.sky], css = document.documentElement.style, plane = p => c => `translate(0px, ${p}px) matrix(1, 0, ${c[0]}, ${-c[1]}, 0, 0) translate(0px, ${-p}px)`;
    const vars = { top: s.top, back: s.back, mid: s.mid, ground: s.ground, disc: s.disc, halo: s.halo, stars: s.stars, beam: s.beam, sun: `translate(${s.sun[0]}px, ${s.sun[1]}px)`, wash: s.wash[0], 'wash-by': s.wash[1],
      cast1: plane(735)(s.cast), dark1: s.cast[2], cast2: plane(735)(s.cast2), dark2: s.cast2[2], down1: plane(690)(s.cast), down2: plane(690)(s.cast2), // the concrete, then the bare ground it lands on
      gore: this.look.trim, gore2: bright(this.look.trim) > 0.8 ? '#98a1aa' : '#f2f3f4' };
    for (const [name, value] of Object.entries(vars)) css.setProperty(`--${name}`, value);
    document.body.dataset.sky = this.sky;
    this.last = null;
    if (!this.gl) return;
    this.gl.load(this.look);
    this.gl.draw(512, 512, { yaw: 0.45, pitch: 0, scale: 1 / this.reach(), light: s.light });
    const outline = this.gl.canvas.toDataURL(); // its shape is the shadow
    document.querySelectorAll('.shadow').forEach(i => i.setAttribute('href', outline));
  },
  reach() { return this.look.length / 2 + 16; }, // half the height of the square the rocket is drawn in, in cm

  launchSite(now, dt) {
    const w = this.wanted, a = this.seen, r = this.look, still = matchMedia('(prefers-reduced-motion: reduce)').matches, $ = id => document.getElementById(id);
    const near = (from, to, speed) => still || Math.abs(to - from) < 0.002 ? to : from + (to - from) * (1 - Math.exp(-dt * speed));
    a.height = near(a.height, Math.max(0, w.height), 10); a.pitch = near(a.pitch, w.pitch, 12); a.yaw = near(a.yaw, w.yaw, 12);
    a.mx = near(a.mx, r.tvc ? w.motor[0] : 0, 20); a.my = near(a.my, r.tvc ? w.motor[1] : 0, 20);
    a.arm = near(a.arm, w.flown ? 0 : 1, 8); a.open = near(a.open, w.falling && r.chute ? 1 : 0, 5); a.rest = near(a.rest, w.landed ? 1 : 0, 6);
    const box = $('scenery').getBoundingClientRect(), key = JSON.stringify([a, w.burning, box.width, box.height, box.top, this.swivel]);
    if (key === this.last && !w.burning && !(a.open && !still)) return; // nothing moved
    this.last = key;

    const k = 356 / (r.length * 0.6 + 40), half = r.length * k / 2, mid = 656 - half, rad = Math.PI / 180, tip = a.pitch * rad;
    // On the ground the rocket rests on its lowest point, whichever way it came down.
    const lowest = half * Math.abs(Math.cos(tip)) + r.width * k * 0.6 * Math.abs(Math.sin(tip)), rest = 686 - mid - lowest;
    const lift = -80 + a.open * Math.min(1, a.height / 10) * 50 + a.rest * rest, move = (id, t) => $(id).setAttribute('transform', t);
    const far = 260 * (1 - Math.exp(-a.height / 210)); // hills sink more slowly the higher it goes
    move('back', `translate(0 ${far * 0.5})`); move('mid', `translate(0 ${far})`); move('near', `translate(0 ${Math.min(a.height, 300) * 9 - 80})`);
    move('lift', `translate(0 ${lift})`);
    const edge = 926 - (76 - r.width * k / 2) * a.arm, armY = 656 - r.length * k * 0.56, foot = r.width * k * 0.42;
    $('arm').setAttribute('d', `M934 ${armY}H${edge}`); $('clampArm').setAttribute('d', `M${edge} ${armY}v-9v18`); $('posts').setAttribute('d', `M${850 - foot} 692V654M${850 + foot} 692V654`);
    move('leaning', `rotate(${a.pitch} 850 ${mid})`);
    $('flame').toggleAttribute('hidden', !w.burning);
    if (w.burning) {
      move('flame', `rotate(${-a.mx * this.swivel} 850 656) translate(0 ${r.width * k * (r.tvc ? 0.6 : 0.3) - 20})`);
      $('fireShape').setAttribute('d', `M841 676C826 720 838 760 850 ${800 + (still ? 0 : 14 * Math.sin(now / 25))} 862 760 874 720 859 676Z`);
    }
    $('canopy').toggleAttribute('hidden', a.open < 0.02);
    if (a.open >= 0.02) move('canopy', `translate(${Math.sin(tip) * half} ${mid - Math.cos(tip) * half - 300}) rotate(${still ? 0 : 4 * Math.sin(now / 670)} 850 292) translate(850 292) scale(${-a.open} ${0.4 + 0.6 * a.open}) translate(-850 -292)`);
    const reach = this.reach() * k, up = a.height * 9 - lift - 80;
    document.querySelectorAll('.shadow').forEach(i => {
      for (const [n, v] of [['x', 850 - reach], ['y', mid - reach], ['width', reach * 2], ['height', reach * 2]]) i.setAttribute(n, v);
      i.setAttribute('transform', `translate(0 ${-up}) rotate(${a.pitch} 850 ${mid})`); i.setAttribute('opacity', Math.max(0, 1 - a.height / 14));
    });

    if (!this.gl) return;
    const scale = Math.max(box.width / 1440, box.height / 900), size = reach * 2 * scale, ship = $('ship'), px = Math.min(1600, Math.round(size * Math.min(2, devicePixelRatio || 1)));
    if (!px) return;
    ship.style.width = ship.style.height = `${size}px`;
    ship.style.transform = `translate(${box.left + box.width / 2 + 130 * scale - size / 2}px, ${box.top + box.height / 2 + (mid + lift - 450) * scale - size / 2}px) rotate(${a.pitch}deg)`;
    // The page tilts the picture, so the light has to be tilted back first or it would turn with the rocket.
    const s = SKIES[document.documentElement.dataset.theme === 'light' ? 'Day' : this.sky], [x, y, z] = s.light.from, from = [x * Math.cos(tip) - y * Math.sin(tip), x * Math.sin(tip) + y * Math.cos(tip), z];
    this.gl.draw(px, px, { yaw: 0.45, pitch: a.yaw * rad, scale: 1 / this.reach(), light: s.light, from, motor: [a.mx * this.swivel, a.my * this.swivel] });
    this.copy(ship, px, px);
  },

  // The rocket on its own, in the customize view. Always daylight here, so the colors being picked look true.
  spin: 0.45, tilt: 0.12, held: false,
  model(now) {
    const c = document.getElementById('model'), r = this.look, k = Math.min(2, devicePixelRatio || 1), w = Math.round(c.clientWidth * k), h = Math.round(c.clientHeight * k), still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!w || !h || !this.gl) return;
    if (!this.held && !still) this.spin += 0.006;
    const m = r.tvc ? 10 : 0;
    this.gl.draw(w, h, { yaw: this.spin, pitch: this.tilt, scale: 1.7 / (r.length * 0.6 + 52), depth: 0.004, light: SKIES.Day.light, motor: still ? [m, 0] : [m * Math.sin(now / 450), m * Math.cos(now / 640)] });
    this.copy(c, w, h);
  },
  turn(x, y) { this.held = true; this.spin += x; this.tilt = Math.max(-0.6, Math.min(0.9, this.tilt + y)); },
  copy(to, w, h) {
    if (to.width !== w || to.height !== h) { to.width = w; to.height = h; }
    const g = to.getContext('2d'); g.clearRect(0, 0, w, h); g.drawImage(this.gl.canvas, 0, 0);
  },
};
const bright = c => { const [r, g, b] = rgb(c); return r * 0.3 + g * 0.59 + b * 0.11; };
