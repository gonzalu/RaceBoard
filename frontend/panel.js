/*
 * RaceBoard: a virtual LED matrix timing board.
 *
 * A framebuffer of individually addressed LEDs, text drawn from the Adafruit
 * GFX 5x7 bitmap font, and every lit LED painted as a physical dot. No styled
 * HTML text anywhere.
 *
 * The pages are laid out on 256x144, 16:9, the smallest size that fits the
 * whole 22-car field at once: two columns of eleven, no paging during a race.
 * The panel itself is a little bigger, 272x155: the timing tower and the car
 * map use all of it (the tower's rows are taller and wider, for team logos),
 * every other page sits in its middle. Still small enough that a TV which
 * crops the edges of the picture shows all of it.
 */

const FW = 272, FH = 155, TILE = 16;
const PAGE_W = 256, PAGE_H = 144;
// the page being drawn: its size, and where its top left sits on the panel
let W = PAGE_W, H = PAGE_H, ox = 0, oy = 0;

// full: the whole panel (tower, car map); otherwise a 256x144 page, centred
function page(full) {
  if (full) { W = FW; H = FH; ox = 0; oy = 0; }
  else { W = PAGE_W; H = PAGE_H; ox = (FW - PAGE_W) >> 1; oy = (FH - PAGE_H) >> 1; }
}
const CHAR_W = 6, CHAR_H = 8;

const CFG = {
  POLL_MS: 1000,
  FIELD_MS: 8000,     // how long each timing column (interval, gap, last lap) holds
  RC_MS: 4000,        // a long race control message pages in chunks this fast
  MAP_EVERY_MS: 20000, // during a session, the car map comes up this often
  MAP_MS: 5000,        // and stays this long (0: never)
  STALE_S: 90,        // feed silent this long during a session: say so
  ALERT_MS: 6000,     // how long a full-screen alert holds
  ALERT_QUEUE: 3,     // alerts waiting beyond this are dropped, oldest first
};

const C = {
  text: 0xeaf4ff, dim: 0x6d8595, faint: 0x2a3640,
  amber: 0xffb000, purple: 0xb04dff, cyan: 0x66d9ff,
  green: 0x2bd94a, yellow: 0xffd400, red: 0xff2a1f, white: 0xf2f2f2, black: 0x000000,
};
// F1's compounds; IndyCar's Firestones are P (primary) and A (alternate, red walls)
const TYRE = { S: C.red, M: C.yellow, H: C.white, I: C.green, W: 0x2a7fff, P: C.white, A: C.red };

const cvs = document.getElementById('panel');
const ctx = cvs.getContext('2d');
const fb = new Uint32Array(FW * FH);    // 0 = LED off
let shown = new Uint32Array(FW * FH);   // what's on the canvas now, to skip idle repaints
let pitch = 4;
let gridCanvas = null;

/* ---------- framebuffer ---------- */

function clear() { fb.fill(0); }

function setPx(x, y, color) {
  x |= 0; y |= 0;
  if (x < 0 || y < 0 || x >= W || y >= H) return;   // clipped to the page
  fb[(y + oy) * FW + x + ox] = color | 0x1000000;   // high bit marks "lit", so black is drawable
}

function fillRect(x, y, w, h, color) {
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) setPx(x + i, y + j, color);
}

function hLine(y, color) { for (let x = 0; x < W; x++) setPx(x, y, color); }

function drawText(x, y, text, color, scale = 1) {
  text = String(text);
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 32 || code > 126) code = 63;
    const gx = x + i * CHAR_W * scale;
    for (let col = 0; col < 5; col++) {
      const bits = GLCD_FONT[code * 5 + col];
      if (!bits) continue;
      for (let row = 0; row < 8; row++) {
        if (!(bits & (1 << row))) continue;
        if (scale === 1) setPx(gx + col, y + row, color);
        else fillRect(gx + col * scale, y + row * scale, scale, scale, color);
      }
    }
  }
  return text.length * CHAR_W * scale;
}

const textW = (t, scale = 1) => String(t).length * CHAR_W * scale;
const drawRight = (xr, y, t, c, s = 1) => drawText(xr - textW(t, s) + s, y, t, c, s);
const drawCentered = (y, t, c, s = 1) => drawText(Math.round((W - textW(t, s)) / 2), y, t, c, s);
// Classic Chromecasts run a pre-2020 Chromium: no nullish or optional
// chaining operators in this file, or the whole script fails to parse.
const orIf = (v, d) => (v == null ? d : v);
const fit = (t, n) => String(orIf(t, '')).slice(0, n);
const hex = h => parseInt(h || 'ffffff', 16);

// the server's settings (raceboard.env), or d until the first answer
function option(name, d) {
  const o = data && data.options;
  return o && o[name] != null ? o[name] : d;
}

// RACEBOARD_FAVOURITE: the driver's row gets a dark blue strip behind it
const isFav = code => option('favourites', []).indexOf(code) >= 0;
const FAV_BG = 0x0b2a55;
function favStrip(code, x, y, w, h) {
  if (isFav(code)) fillRect(x, y, w, h, FAV_BG);
}

// a 5-wide, 3-high triangle, up or down, centred on a text line
function drawArrow(x, y, up, color) {
  for (let j = 0; j < 3; j++) {
    const row = up ? j : 2 - j;
    for (let i = 2 - j; i <= 2 + j; i++) setPx(x + i, y + 2 + row, color);
  }
}

// places gained or lost: a green up arrow, a red down arrow, or nothing
function drawChange(xr, y, n) {
  if (!n) return;
  const t = String(Math.abs(n));
  drawRight(xr, y, t, n > 0 ? C.green : C.red);
  drawArrow(xr - textW(t) - 5, y, n > 0, n > 0 ? C.green : C.red);
}

/* ---------- canvas ---------- */

function layoutCanvas() {
  pitch = Math.max(2, Math.floor(Math.min(innerWidth * 0.96 / FW, innerHeight * 0.94 / FH)));
  cvs.width = FW * pitch;
  cvs.height = FH * pitch;
  buildGrid();
  shown = new Uint32Array(FW * FH).fill(0xffffffff);   // force a full repaint
  render();
}

// The unlit LEDs never change, so bake them once and blit.
function buildGrid() {
  gridCanvas = document.createElement('canvas');
  gridCanvas.width = cvs.width;
  gridCanvas.height = cvs.height;
  const g = gridCanvas.getContext('2d');
  g.fillStyle = '#020202';
  g.fillRect(0, 0, cvs.width, cvs.height);
  // kept very dark: on a TV with a poor black level anything brighter turns
  // the whole panel grey
  const r = Math.max(0.6, pitch * 0.26);
  g.fillStyle = '#0a0a0a';
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      g.beginPath();
      g.arc(x * pitch + pitch / 2, y * pitch + pitch / 2, r, 0, Math.PI * 2);
      g.fill();
    }
  }
  g.strokeStyle = 'rgba(0,0,0,0.5)';
  g.lineWidth = 1;
  for (let x = TILE; x < FW; x += TILE) { g.beginPath(); g.moveTo(x * pitch, 0); g.lineTo(x * pitch, cvs.height); g.stroke(); }
  for (let y = TILE; y < FH; y += TILE) { g.beginPath(); g.moveTo(0, y * pitch); g.lineTo(cvs.width, y * pitch); g.stroke(); }
}

function render() {
  // a Chromecast has little GPU to spare; when nothing changed, draw nothing
  let same = true;
  for (let i = 0; i < fb.length; i++) if (fb[i] !== shown[i]) { same = false; break; }
  if (same) return;
  shown.set(fb);

  ctx.drawImage(gridCanvas, 0, 0);
  const r = Math.max(0.8, pitch * 0.36);
  ctx.shadowBlur = pitch * 0.8;
  // batch by colour: one path per colour is far cheaper than one per LED
  const byColour = new Map();
  for (let i = 0; i < fb.length; i++) {
    const v = fb[i];
    if (!v) continue;
    const c = v & 0xffffff;
    let list = byColour.get(c);
    if (!list) byColour.set(c, list = []);
    list.push(i);
  }
  for (const [c, list] of byColour) {
    const css = '#' + c.toString(16).padStart(6, '0');
    ctx.fillStyle = css;
    ctx.shadowColor = c ? css : 'transparent';
    ctx.beginPath();
    for (const i of list) {
      const x = i % FW, y = (i / FW) | 0;
      const cx = x * pitch + pitch / 2, cy = y * pitch + pitch / 2;
      ctx.moveTo(cx + r, cy);
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  ctx.shadowBlur = 0;
}

/* ---------- formatting ---------- */

function fmtClock(s) {
  if (s == null) return '';
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtCountdown(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24;
  const m = Math.floor(s / 60) % 60, sec = s % 60;
  const p = n => String(n).padStart(2, '0');
  return d ? `${d}D ${p(h)}:${p(m)}:${p(sec)}` : `${p(h)}:${p(m)}:${p(sec)}`;
}

/* ---------- timing tower ---------- */

/* ---------- flags ---------- */

// Every flag is 10x7 LEDs, drawn by hand, one letter per LED. Black is a dim
// grey: a black LED is an unlit one, and half of Germany would vanish.
const FLAG_INK = {
  r: 0xe8112d, w: 0xf2f2f2, b: 0x1e5bd8, n: 0x1a3a8c, g: 0x14a44d, y: 0xffd400, k: 0x3a3a3a,
  o: 0xff8c1a, m: 0x8a1538, c: 0x5bc8f0, f: 0xff9933, d: 0x8b5a2b,
};
const v3 = (a, b, c) => Array(7).fill(a.repeat(3) + b.repeat(4) + c.repeat(3));
const h3 = (a, b, c) => [a, a, b, b, b, c, c].map(x => x.repeat(10));
const h2 = (a, b) => [a, a, a, a, b, b, b].map(x => x.repeat(10));
const cross = (bg, fg) => [0, 1, 2, 3, 4, 5, 6].map(y => (y === 3 ? fg.repeat(10) : bg.repeat(3) + fg + bg.repeat(6)));
const FLAGS = {
  it: v3('g', 'w', 'r'), fr: v3('b', 'w', 'r'), be: v3('k', 'y', 'r'), ie: v3('g', 'w', 'o'),
  mx: ['gggwwwwrrr', 'gggwwwwrrr', 'gggwwwwrrr', 'gggwddwrrr', 'gggwwwwrrr', 'gggwwwwrrr', 'gggwwwwrrr'],
  de: h3('k', 'r', 'y'), at: h3('r', 'w', 'r'), nl: h3('r', 'w', 'b'), hu: h3('r', 'w', 'g'),
  ru: h3('w', 'b', 'r'), es: h3('r', 'y', 'r'), mc: h2('r', 'w'), id: h2('r', 'w'), pl: h2('w', 'r'),
  co: ['y', 'y', 'y', 'b', 'b', 'r', 'r'].map(x => x.repeat(10)),
  th: ['r', 'w', 'n', 'n', 'n', 'w', 'r'].map(x => x.repeat(10)),
  ar: h3('c', 'w', 'c').map((r, y) => (y === 3 ? 'wwwwyywwww' : r)),
  in: h3('f', 'w', 'g').map((r, y) => (y === 3 ? 'wwwwnnwwww' : r)),
  az: h3('c', 'r', 'g').map((r, y) => (y === 3 ? 'rrrrwwrrrr' : r)),
  dk: cross('r', 'w'), se: cross('b', 'y'), fi: cross('w', 'n'),
  ch: ['rrrrrrrrrr', 'rrrrwwrrrr', 'rrrrwwrrrr', 'rrwwwwwwrr', 'rrrrwwrrrr', 'rrrrwwrrrr', 'rrrrrrrrrr'],
  jp: ['wwwwwwwwww', 'wwwwrrwwww', 'wwwrrrrwww', 'wwwrrrrwww', 'wwwrrrrwww', 'wwwwrrwwww', 'wwwwwwwwww'],
  kr: ['wwwwwwwwww', 'kwwwwwwwwk', 'wwwwrrwwww', 'wwwrrbbwww', 'wwwwbbwwww', 'kwwwwwwwwk', 'wwwwwwwwww'],
  ca: ['rrwwwwwwrr', 'rrwwrrwwrr', 'rrwrrrrwrr', 'rrwwrrwwrr', 'rrwwwrwwrr', 'rrwwwwwwrr', 'rrwwwwwwrr'],
  br: ['ggggyygggg', 'gggyyyyggg', 'ggyybbyygg', 'gyybbbbyyg', 'ggyybbyygg', 'gggyyyyggg', 'ggggyygggg'],
  pt: ['ggggrrrrrr', 'ggggrrrrrr', 'gggyyrrrrr', 'gggyyrrrrr', 'gggyyrrrrr', 'ggggrrrrrr', 'ggggrrrrrr'],
  gb: ['rwnwrrwnwr', 'nwwwrrwwwn', 'wwwwrrwwww', 'rrrrrrrrrr', 'wwwwrrwwww', 'nwwwrrwwwn', 'rwnwrrwnwr'],
  us: ['nwnwrrrrrr', 'wnwnwwwwww', 'nwnwrrrrrr', 'nnnnwwwwww', 'rrrrrrrrrr', 'wwwwwwwwww', 'rrrrrrrrrr'],
  au: ['wrwnnnnnnn', 'rrrnnnnwnn', 'wrwnnnnnnn', 'nnnnnnnnnw', 'nwnnnnnwnn', 'nnnnnnnnnn', 'nnnnnnnwnn'],
  nz: ['wrwnnnnnnn', 'rrrnnnnrnn', 'wrwnnnnnnn', 'nnnnnnnnnr', 'nnnnnnnrnn', 'nnnnnnnnnn', 'nnnnnnnrnn'],
  cn: ['rryrrrrrrr', 'ryyyryrrrr', 'rryrrrrrrr', 'rrrrryrrrr', 'rrrrrrrrrr', 'rrrrrrrrrr', 'rrrrrrrrrr'],
  qa: ['wwwmmmmmmm', 'wwwwmmmmmm', 'wwwmmmmmmm', 'wwwwmmmmmm', 'wwwmmmmmmm', 'wwwwmmmmmm', 'wwwmmmmmmm'],
  bh: ['wwwrrrrrrr', 'wwwwrrrrrr', 'wwwrrrrrrr', 'wwwwrrrrrr', 'wwwrrrrrrr', 'wwwwrrrrrr', 'wwwrrrrrrr'],
  sa: ['gggggggggg', 'gggggggggg', 'ggwgwgwwgg', 'ggwwwwwwgg', 'gggggggggg', 'gggwwwwwgg', 'gggggggggg'],
  ae: ['rrrggggggg', 'rrrggggggg', 'rrrwwwwwww', 'rrrwwwwwww', 'rrrwwwwwww', 'rrrkkkkkkk', 'rrrkkkkkkk'],
  sg: ['rrrrrrrrrr', 'rwrwrrrrrr', 'rwrrrrrrrr', 'rrrrrrrrrr', 'wwwwwwwwww', 'wwwwwwwwww', 'wwwwwwwwww'],
  my: ['nnnnnrrrrr', 'nyynnwwwww', 'nyynnrrrrr', 'nnnnnwwwww', 'rrrrrrrrrr', 'wwwwwwwwww', 'rrrrrrrrrr'],
  tr: ['rrrrrrrrrr', 'rrwwrrrrrr', 'rwrrrrrrrr', 'rwrrrwrrrr', 'rwrrrrrrrr', 'rrwwrrrrrr', 'rrrrrrrrrr'],
  cz: ['bwwwwwwwww', 'bbwwwwwwww', 'bbbwwwwwww', 'bbbbrrrrrr', 'bbbrrrrrrr', 'bbrrrrrrrr', 'brrrrrrrrr'],
  za: ['gwrrrrrrrr', 'kgwwwwwwww', 'kygggggggg', 'kygggggggg', 'kygggggggg', 'kgwwwwwwww', 'gwbbbbbbbb'],
  ve: h3('y', 'b', 'r').map((r, y) => (y === 3 ? 'bbbwwwwbbb' : r)),
};
// Draws a flag with its top-left LED at (x, y), each LED scale x scale. Unknown: nothing.
function drawFlag(code, x, y, scale = 1) {
  const art = FLAGS[code];
  if (!art) return false;
  art.forEach((row, j) => {
    for (let i = 0; i < 10; i++) fillRect(x + i * scale, y + j * scale, scale, scale, FLAG_INK[row[i]]);
  });
  return true;
}
const FLAG_W = 10;

const ROW_Y0 = 23, ROW_PITCH = 10, ROWS = 11, COL_X = [0, 129];

function timingFields(t) {
  // MotoGP's feed has no grid, so no places gained since the start
  if (t.series === 'motogp' && t.type === 'Race') return [['interval', 'INTERVAL'], ['gap', 'GAP'], ['last', 'LAST LAP']];
  return t.type === 'Race'
    ? [['interval', 'INTERVAL'], ['gap', 'GAP'], ['last', 'LAST LAP'], ['gained', 'SINCE START']]
    : [['best', 'BEST LAP'], ['gap', 'GAP']];
}

const isDone = t => ['Finished', 'Finalised', 'Ends'].includes(t.status);
// a car stopped on track mid-session is news; after the flag it's just a DNF
const isOut = (t, r) => r.retired || (r.stopped && isDone(t));

function rowValue(t, r, field, index) {
  if (isOut(t, r)) return ['OUT', C.dim];
  if (r.stopped) return ['STOPPED', C.red];
  // In a running race a stop is the news, so it takes the value column. In
  // practice, qualifying and after the flag the times matter more; the pit
  // column beside the tyre says who's in.
  if (t.type === 'Race' && !isDone(t)) {
    if (r.in_pit) return ['IN PIT', C.cyan];
    if (r.pit_out) return ['PIT EXIT', C.cyan];
  }
  if (field === 'gained') {
    if (t.status === 'Inactive') return ['', C.dim];   // on the grid: nothing gained yet
    const g = r.gained;
    if (g == null) return [r.grid ? '' : 'PIT START', C.dim];
    return g > 0 ? [`+${g}`, C.green] : g < 0 ? [`${g}`, C.red] : ['=', C.dim];
  }
  let v = r[field] || '';
  if (!v && index === 0) {
    // the leader has no gap or interval to show
    if (t.type === 'Race' && field !== 'last') v = 'LEADER';
    else if (field === 'gap') v = r.best || '';
  }
  return [v, r.out ? C.dim : C.text];
}

// 5x7 markers for the gap between position and name, as on the broadcast
// tower: '#' lit, '-' left dark inside a lit block
const MARKS = {
  // a stewards' block: '!' cut out of a yellow (investigation) or red (penalty) tile
  inv: ['#####', '##-##', '##-##', '##-##', '#####', '##-##', '#####'],
  // fastest lap: a small clock
  fast: ['.....', '.###.', '#.#.#', '#.###', '#...#', '.###.', '.....'],
};

function drawMark(x, y, art, color) {
  art.forEach((row, j) => {
    for (let i = 0; i < 5; i++) if (row[i] === '#') setPx(x + i, y + j, color);
  });
}

// The tower uses the whole panel: rows 11 LEDs apart (room for a 9x9 team
// logo with a gap to the next) and columns 134 wide, the logo in front.
const T_Y0 = 24, T_PITCH = 11, T_COL_X = [0, 137], T_COL_W = 134;

// teams.js draws the logos; with RACEBOARD_LOGOS=0, or a page left over from
// before teams.js existed, the colour bars stand in
function teamLogoDrawn(team, x, y) {
  const off = data && data.options && data.options.logos === false;
  return !off && typeof drawTeamLogo === 'function' && drawTeamLogo(team, x, y);
}

function drawTowerRow(t, r, i, field, index) {
  const x0 = T_COL_X[i < ROWS ? 0 : 1];
  const y = T_Y0 + (i % ROWS) * T_PITCH;   // the text's top row; the logo starts one above
  const dim = r.out || isOut(t, r);
  favStrip(r.tla, x0 + 10, y - 1, T_COL_W - 10, 9);
  // the team's logo, or (no logo for the team, MotoGP) its colour bar
  if (dim || !teamLogoDrawn(r.team, x0, y - 1)) fillRect(x0 + 3, y, 2, 7, dim ? C.faint : hex(r.colour));
  drawRight(x0 + 23, y, orIf(r.pos, '-'), dim ? C.dim : C.text);
  drawText(x0 + 30, y, r.tla, dim ? C.dim : (r.fastest ? C.purple : C.text));
  // stewards first (a penalty over an investigation), then the fastest lap
  if (r.mark === 'pen') drawMark(x0 + 24, y, MARKS.inv, C.red);
  else if (r.mark === 'inv') drawMark(x0 + 24, y, MARKS.inv, C.yellow);
  else if (r.fastest && !dim) drawMark(x0 + 24, y, MARKS.fast, C.purple);
  const [v, col] = rowValue(t, r, field, index);
  drawRight(x0 + 101, y, fit(v, 8), col);
  if (r.tyre) {
    drawText(x0 + 108, y, r.tyre, dim ? C.dim : (TYRE[r.tyre] || C.text));
    if (r.tyre_laps != null) drawRight(x0 + 125, y, fit(r.tyre_laps, 2), C.dim);
  } else if (r.number) {
    drawRight(x0 + 125, y, fit(r.number, 2), C.dim);   // MotoGP: no tyres in its feed, so the bike's number
  }
  // pit column: P in the pit lane, E on the way out
  if (!dim && r.in_pit) drawText(x0 + 129, y, 'P', C.cyan);
  else if (!dim && r.pit_out) drawText(x0 + 129, y, 'E', C.green);
}

// RACEBOARD_BIG_TEXT: the leaders only, at twice the size. A favourite
// further back takes the last row, so they're always on screen.
const BIG_ROWS = 6, BIG_PITCH = 20;

function drawBigRows(t, field) {
  const all = t.rows.map((r, i) => [r, i]);
  const list = all.slice(0, BIG_ROWS);
  const fav = all.filter(x => isFav(x[0].tla))[0];
  if (fav && fav[1] >= BIG_ROWS) list[BIG_ROWS - 1] = fav;
  list.forEach(([r, index], i) => {
    const y = T_Y0 + i * BIG_PITCH;
    const dim = r.out || isOut(t, r);
    favStrip(r.tla, 0, y - 1, W, 18);
    if (dim || !teamLogoDrawn(r.team, 1, y + 3)) fillRect(3, y, 4, 15, dim ? C.faint : hex(r.colour));
    drawRight(38, y, orIf(r.pos, '-'), dim ? C.dim : C.text, 2);
    if (r.mark === 'pen') drawMark(43, y + 4, MARKS.inv, C.red);
    else if (r.mark === 'inv') drawMark(43, y + 4, MARKS.inv, C.yellow);
    else if (r.fastest && !dim) drawMark(43, y + 4, MARKS.fast, C.purple);
    drawText(53, y, r.tla, dim ? C.dim : (r.fastest ? C.purple : C.text), 2);
    const [v, col] = rowValue(t, r, field, index);
    if (v.length > 10) drawRight(208, y + 4, v, col);
    else drawRight(208, y, v, col, 2);
    if (r.tyre) {
      drawText(220, y, r.tyre, dim ? C.dim : (TYRE[r.tyre] || C.text), 2);
      if (r.tyre_laps != null) drawRight(247, y + 4, fit(r.tyre_laps, 2), C.dim);
    } else if (r.number) {
      drawRight(247, y, fit(r.number, 2), C.dim, 2);
    }
    if (!dim && r.in_pit) drawText(258, y, 'P', C.cyan, 2);
    else if (!dim && r.pit_out) drawText(258, y, 'E', C.green, 2);
  });
}

// Qualifying knockout lines: Q1 drops the bottom half of the cars past ten
// (P17-22 with 22 cars, P16-20 with 20), Q2 drops the rest down to the top
// ten. The line for the part being run is red; earlier parts' lines stay in
// grey, above the cars they knocked out.
function drawCutLines(t) {
  if (t.type !== 'Qualifying' || t.series || !t.part) return;   // F1's knockout format only
  const n = t.rows.length;
  if (n <= 10) return;
  const cuts = [n - Math.ceil((n - 10) / 2), 10];
  for (let p = 1; p <= Math.min(t.part, 2); p++) {
    const after = cuts[p - 1];   // the line goes under this position
    if (after < 1 || after >= Math.min(n, ROWS * 2)) continue;
    const i = after - 1;
    const x0 = T_COL_X[i < ROWS ? 0 : 1];
    const y = T_Y0 + (i % ROWS) * T_PITCH + 8;   // in the gap under the row
    fillRect(x0, y, T_COL_W, 1, p === t.part ? C.red : C.faint);
  }
}

function buildTimingFrame(data, fieldIdx, rcIdx) {
  const t = data.timing;
  page(true);
  clear();

  // header: where and what, then laps or the session clock
  drawText(0, 1, fit(`${t.meeting} ${t.session}`, 30), C.text);
  const stale = !data.feed.replay && data.feed.age_s != null && data.feed.age_s > CFG.STALE_S;
  if (stale) drawRight(W - 1, 1, 'NO FEED', C.red);
  else if (t.type === 'Race' && t.laps) drawRight(W - 1, 1, `LAP ${orIf(t.lap, 0)}/${t.laps}`, C.amber);
  else if (remainingNow() != null && !startsInNow()) drawRight(W - 1, 1, fmtClock(remainingNow()), C.amber);

  // track status: green is just a word, anything else takes the whole band
  const fields = timingFields(t);
  const [field, label] = fields[fieldIdx % fields.length];
  const tc = t.track.colour;
  const startsIn = startsInNow();
  if (startsIn) {
    // before the session: count down to its scheduled start
    fillRect(0, 10, W, 10, C.white);
    drawCentered(11, `STARTS IN ${fmtClock(startsIn)}`, C.black);
  } else if (tc === 'green' || !t.track.text) {
    drawText(0, 11, t.track.text || '', C.green);
    if (t.no_overtake) drawCentered(11, 'OVERTAKE OFF', C.amber);
    drawRight(W - 1, 11, label, C.dim);
  } else {
    const bg = { yellow: C.yellow, red: C.red, white: C.white }[tc] || C.text;
    fillRect(0, 10, W, 10, bg);
    drawCentered(11, t.track.text, C.black);
  }
  hLine(21, C.faint);

  if (option('big_text', false)) {
    drawBigRows(t, field);
  } else {
    t.rows.slice(0, ROWS * 2).forEach((r, i) => drawTowerRow(t, r, i, field, i));
    drawCutLines(t);
  }

  // footer: race control, or the weather when race control has nothing to say
  hLine(H - 11, C.faint);
  const rc = t.race_control.length ? t.race_control[t.race_control.length - 1] : null;
  if (rc && rc.text) {
    const chunks = chunk(rc.text.toUpperCase(), Math.floor(W / CHAR_W));
    drawText(0, H - 9, chunks[rcIdx % chunks.length], rcColour(rc));
  } else if (t.weather.air) {
    const w = t.weather;
    drawText(0, H - 9, `AIR ${Math.round(w.air)}C  TRACK ${Math.round(w.track)}C${w.rain ? '  RAIN' : ''}`, C.dim);
  }
}

function rcColour(rc) {
  const f = (rc.flag || '').toUpperCase();
  if (f.includes('RED')) return C.red;
  if (f.includes('YELLOW') || (rc.cat || '') === 'SafetyCar') return C.yellow;
  if (f === 'GREEN' || f === 'CLEAR') return C.green;
  if (f === 'BLUE') return 0x2a7fff;
  if (f.includes('CHEQUERED')) return C.white;
  return C.amber;
}

// split on word boundaries into lines of at most n characters
function chunk(text, n) {
  const out = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (!line) line = word.slice(0, n);
    else if (line.length + 1 + word.length <= n) line += ' ' + word;
    else { out.push(line); line = word.slice(0, n); }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

/* ---------- between sessions ---------- */

// RACEBOARD_PAGES' names for the pages that aren't called the same here
const PAGE_GROUP = {
  moto_next: 'motogp', moto_riders: 'motogp', moto_last: 'motogp',
  indy_next: 'indycar', indy_drivers: 'indycar', indy_last: 'indycar',
};

function idlePages(idle) {
  const want = option('pages', []);
  const all = allPages(idle);
  const some = all.filter(p => want.indexOf(PAGE_GROUP[p] || p) >= 0);
  return some.length ? some : all;   // a list with nothing to show would leave the board empty
}

function allPages(idle) {
  const pages = [];
  if (idle.next) pages.push('next');
  if (idle.next && (idle.track || idle.forecast || idle.map)) pages.push('track');
  if (idle.next && idle.facts) pages.push('facts');
  if (idle.sprint && idle.sprint.length) pages.push('sprint');
  if (idle.quali && idle.quali.length) pages.push('quali');
  if (idle.drivers.length) pages.push('drivers');
  if (idle.teams.length) pages.push('teams');
  if (idle.last) pages.push('last');
  const m = idle.motogp;
  if (m && m.next) pages.push('moto_next');
  if (m && m.standings && m.standings.length) pages.push('moto_riders');
  if (m && m.result && m.result.rows.length) pages.push('moto_last');
  const ic = idle.indycar;
  if (ic && ic.next) pages.push('indy_next');
  if (ic && ic.standings && ic.standings.length) pages.push('indy_drivers');
  if (ic && ic.result && ic.result.rows.length) pages.push('indy_last');
  if (idle.today && idle.today.items && idle.today.items.length) pages.push('today');
  if (idle.today && idle.today.story) pages.push('story');
  return pages;
}

function sessionLength(s) { return s.len_s ? s.len_s * 1000 : s.name === 'RACE' ? 2 * 3600e3 : 3600e3; }

function buildNextFrame(n) {
  const now = Date.now();
  drawText(0, 1, n.series ? `${n.series} ROUND ${n.round}` : `ROUND ${n.round}`, n.series ? C.amber : C.dim);
  drawRight(W - 1, 1, n.season, C.dim);
  const name = n.name.toUpperCase().replace(' GRAND PRIX', ' GP');
  if (FLAGS[n.flag]) {
    // the host's flag at twice size, beside the name, the pair centred
    const t = fit(name, 18), x = Math.round((W - (FLAG_W * 2 + 8 + textW(t, 2))) / 2);
    drawFlag(n.flag, x, 14, 2);
    drawText(x + FLAG_W * 2 + 8, 13, t, C.text, 2);
  } else {
    drawCentered(13, fit(name, 21), C.text, 2);
  }
  drawCentered(33, fit(`${n.circuit}`.toUpperCase(), 42), C.dim);

  const sessions = n.sessions.map(s => ({ ...s, t: Date.parse(s.utc) }));
  const live = sessions.find(s => s.t <= now && now < s.t + sessionLength(s));
  const next = sessions.find(s => s.t > now);
  if (live) {
    drawCentered(50, `${live.name} IS ON NOW`, C.green, 2);
  } else if (next) {
    drawCentered(46, `${next.name} STARTS IN`, C.dim);
    drawCentered(57, fmtCountdown(next.t - now), C.amber, 2);
  }

  hLine(77, C.faint);
  // F1 has five sessions; a MotoGP weekend's six need a tighter list
  const step = sessions.length > 5 ? 9 : 10;
  let y = sessions.length > 5 ? 80 : 82;
  for (const s of sessions) {
    const past = s.t + sessionLength(s) <= now;
    const col = s === live ? C.green : s === next ? C.amber : past ? C.faint : C.text;
    drawText(40, y, s.name, col);
    drawRight(W - 41, y, s.local, col);
    y += step;
  }
}

function buildDriversFrame(idle) {
  drawStandings('DRIVER STANDINGS', idle.standings_round, idle.drivers);
}

function drawStandings(title, round, list) {
  drawText(0, 1, title, C.text);
  if (round) drawRight(W - 1, 1, `AFTER R${round}`, C.dim);
  hLine(21, C.faint);
  list.slice(0, ROWS * 2).forEach((d, i) => {
    const x0 = COL_X[i < ROWS ? 0 : 1], y = ROW_Y0 + (i % ROWS) * ROW_PITCH;
    favStrip(d.code, x0 + 3, y - 1, 116, 9);
    fillRect(x0, y, 2, 7, hex(d.colour));
    drawRight(x0 + 15, y, orIf(d.pos, '-'), C.text);
    drawFlag(d.flag, x0 + 19, y);
    drawText(x0 + 32, y, d.code, C.text);
    drawRight(x0 + 93, y, d.points, C.amber);
    drawChange(x0 + 117, y, d.change);
  });
}

function buildTeamsFrame(idle) {
  drawText(0, 1, 'CONSTRUCTORS', C.text);
  if (idle.standings_round) drawRight(W - 1, 1, `AFTER R${idle.standings_round}`, C.dim);
  hLine(21, C.faint);
  idle.teams.slice(0, ROWS).forEach((t, i) => {
    const x0 = 40, y = ROW_Y0 + i * ROW_PITCH;
    fillRect(x0, y, 2, 7, hex(t.colour));
    drawRight(x0 + 15, y, orIf(t.pos, '-'), C.text);
    drawFlag(t.flag, x0 + 19, y);
    drawText(x0 + 32, y, fit(t.name, 14), C.text);
    drawRight(x0 + 175, y, t.points, C.amber);
    drawChange(x0 + 205, y, t.change);
  });
}

function buildLastFrame(idle) {
  drawResult(idle.last.name.toUpperCase().replace(' GRAND PRIX', ' GP'), idle.last.results);
}

function drawResult(name, results) {
  drawText(0, 1, fit(name, 30), C.text);
  drawRight(W - 1, 1, 'RESULT', C.dim);
  hLine(21, C.faint);
  results.slice(0, ROWS * 2).forEach((r, i) => {
    const x0 = COL_X[i < ROWS ? 0 : 1], y = ROW_Y0 + (i % ROWS) * ROW_PITCH;
    favStrip(r.code, x0 + 3, y - 1, 123, 9);
    fillRect(x0, y, 2, 7, hex(r.colour));
    drawRight(x0 + 15, y, r.pos, C.text);
    drawFlag(r.flag, x0 + 19, y);
    drawText(x0 + 32, y, r.code, i === 0 ? C.amber : C.text);
    drawRight(x0 + (r.gained == null ? 117 : 105), y, fit(r.result, r.gained == null ? 10 : 9), i === 0 ? C.amber : C.dim);
    drawChange(x0 + 125, y, r.gained);
  });
}

function drawLineSeg(x0, y0, x1, y1, color, thick) {
  // Bresenham: one LED per step, no gaps; thick draws a 2x2 block per step
  x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
  const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    if (thick) fillRect(x0, y0, 2, 2, color); else setPx(x0, y0, color);
    if (x0 === x1 && y0 === y1) return;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

// Sector colours as the TV graphics use them
const SECTORS = [C.red, 0x2a7fff, C.yellow];

// The outline arrives scaled into a unit square, starting at the start/finish
// line in the direction of travel. Fit it to the box, centred, two LEDs thick,
// and colour it in thirds by distance: the feed doesn't say where the real
// sector lines are, so these are close to them rather than exact.
// Douglas-Peucker: drops points that stray less than tol LEDs from the line
// through their neighbours, so a straight that drifts across an LED row
// boundary is drawn as one clean line instead of hopping between rows.
function simplify(pts, tol) {
  const keep = pts.map(() => false);
  keep[0] = keep[pts.length - 1] = true;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const ab = stack.pop(), a = pts[ab[0]], b = pts[ab[1]];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    let far = -1, worst = tol;
    for (let i = ab[0] + 1; i < ab[1]; i++) {
      const d = len ? Math.abs(dy * (pts[i][0] - a[0]) - dx * (pts[i][1] - a[1])) / len
                    : Math.hypot(pts[i][0] - a[0], pts[i][1] - a[1]);   // a closed loop's ends meet
      if (d > worst) { worst = d; far = i; }
    }
    if (far >= 0) { keep[far] = true; stack.push([ab[0], far], [far, ab[1]]); }
  }
  return pts.filter((p, i) => keep[i]);
}

// Draws the track in its sectors, or all in one colour, and returns where on
// it a fraction of the lap (0 at the line) falls, for the car map.
// Lays nearly flat runs of the outline on one LED row (and nearly upright
// runs on one column): a straight that drifts less than an LED would
// otherwise step across a row boundary somewhere along it. Steeper lines,
// real slopes, are left alone. pts is closed: its last point is its first.
function straighten(pts) {
  const n = pts.length - 1;
  for (const ax of [1, 0]) {                  // 1: rows (flat runs), 0: columns
    const along = 1 - ax;
    const flat = i => {
      const a = pts[i], b = pts[i + 1];
      return Math.abs(b[ax] - a[ax]) <= 1.2 && Math.abs(b[along] - a[along]) >= 4;
    };
    let i = 0;
    while (i < n) {
      if (!flat(i)) { i++; continue; }
      let j = i;
      while (j < n && flat(j)) j++;           // segments i..j-1 are one flat run
      let sum = 0;
      for (let k = i; k <= j; k++) sum += pts[k][ax];
      const v = Math.round(sum / (j - i + 1));
      for (let k = i; k <= j; k++) pts[k][ax] = v;
      i = j;
    }
    pts[n][ax] = pts[0][ax];                  // keep the loop closed
  }
  return pts;
}

function drawMap(m, bx, by, bw, bh, colour) {
  const k = Math.min((bw - 2) / m.w, (bh - 2) / m.h);
  const ox = bx + Math.round((bw - 2 - m.w * k) / 2), oy = by + Math.round((bh - 2 - m.h * k) / 2);
  const raw = m.points.map(p => [ox + p[0] * k, oy + p[1] * k]);
  raw.push(raw[0]);
  const pts = straighten(simplify(raw, 0.7));
  pts.pop();   // the loop closes itself below
  const n = pts.length;
  const seg = [];
  let total = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    seg.push(len);
    total += len;
  }
  let run = 0;
  for (let i = 0; i < n; i++) {
    let a = pts[i], from = run;
    const b = pts[(i + 1) % n], to = run + seg[i];
    // split the segment wherever it crosses into the next sector
    for (let s = 1; s <= 2; s++) {
      const cut = total * s / 3;
      if (from < cut && to > cut) {
        const t = (cut - run) / seg[i];
        const c = [pts[i][0] + (b[0] - pts[i][0]) * t, pts[i][1] + (b[1] - pts[i][1]) * t];
        drawLineSeg(a[0], a[1], c[0], c[1], colour || SECTORS[s - 1], true);
        a = c; from = cut;
      }
    }
    drawLineSeg(a[0], a[1], b[0], b[1], colour || SECTORS[Math.min(2, Math.floor(from / total * 3))], true);
    run = to;
  }
  return f => {
    let d = (((f % 1) + 1) % 1) * total;
    for (let i = 0; i < n; i++) {
      if (d <= seg[i] || i === n - 1) {
        const a = pts[i], b = pts[(i + 1) % n], t = seg[i] ? Math.min(1, d / seg[i]) : 0;
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      }
      d -= seg[i];
    }
    return pts[0];
  };
}

// The start/finish line, chequered across the track, and a thin arrow in the
// middle of the straight it's on, pointing the way the cars go: outside the
// track, or inside where outside would run off the map. Both are snapped to
// the nearest 45 degrees so they run straight along the LED grid.
const ARROW_OFF = 6;   // LEDs from the track to the arrow

function snapDir(a, b) {
  const ang = Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) / (Math.PI / 4)) * (Math.PI / 4);
  return [Math.round(Math.cos(ang)), Math.round(Math.sin(ang))];
}

function drawStartLine(at, bx, by, bw, bh) {
  const STEP = 0.004;
  const [dx, dy] = snapDir(at(0), at(0.012));            // along the track, -1..1
  // the straight: from the line, back and on while the track keeps this heading
  const same = f => { const d = snapDir(at(f), at(f + STEP)); return d[0] === dx && d[1] === dy; };
  let f0 = 0, f1 = 0;
  while (f0 > -0.3 && same(f0 - STEP)) f0 -= STEP;
  while (f1 < 0.3 && same(f1)) f1 += STEP;
  const p = at(0), mid = at((f0 + f1) / 2);
  const x0 = Math.round(p[0]), y0 = Math.round(p[1]);
  const mx = Math.round(mid[0]), my = Math.round(mid[1]);

  let nx = -dy, ny = dx;                                   // across the track
  if (nx * (mx - (bx + bw / 2)) + ny * (my - (by + bh / 2)) < 0) { nx = -nx; ny = -ny; }   // outward
  const OFF = ARROW_OFF, HALF = 6;
  const inside = (x, y) => x >= bx && x <= bx + bw && y >= by && y <= by + bh;
  const fits = k => inside(mx + nx * k * (OFF + 2) - dx * HALF, my + ny * k * (OFF + 2) - dy * HALF)
                 && inside(mx + nx * k * (OFF + 2) + dx * HALF, my + ny * k * (OFF + 2) + dy * HALF);
  if (!fits(1) && fits(-1)) { nx = -nx; ny = -ny; }

  // a fine chequer, single LEDs of white and dark grey: eight across the
  // track, two along it
  const cx = -dy, cy = dx;
  for (let k = -4; k <= 3; k++) {
    for (let c = 0; c <= 1; c++) {
      const x = x0 + cx * k + dx * c, y = y0 + cy * k + dy * c;
      setPx(x, y, (k + c + 8) % 2 === 0 ? C.white : C.faint);
    }
  }
  // the arrow, one LED thick, with a head two LEDs deep
  const ox = mx + nx * OFF, oy = my + ny * OFF;
  for (let i = -HALF; i <= HALF; i++) setPx(ox + dx * i, oy + dy * i, C.white);
  const tx = ox + dx * HALF, ty = oy + dy * HALF;
  const h1 = [Math.sign(-dx + nx), Math.sign(-dy + ny)], h2 = [Math.sign(-dx - nx), Math.sign(-dy - ny)];
  for (let i = 1; i <= 2; i++) {
    setPx(tx + h1[0] * i, ty + h1[1] * i, C.white);
    setPx(tx + h2[0] * i, ty + h2[1] * i, C.white);
  }
  // the areas they cover, so car labels can keep off them
  const box = (xs, ys) => {
    const l = Math.min.apply(null, xs) - 2, t = Math.min.apply(null, ys) - 2;
    return [l, t, Math.max.apply(null, xs) + 3 - l, Math.max.apply(null, ys) + 3 - t];
  };
  return [box([x0 - 5, x0 + 5], [y0 - 5, y0 + 5]),
          box([ox - dx * HALF, tx, ox + nx * 3, ox - nx * 3], [oy - dy * HALF, ty, oy + ny * 3, oy - ny * 3])];
}

// Every car's code beside its dot, leaders first. Each label tries right,
// left, above and below and takes the first spot that covers no other label,
// dot or the list down the side; in a tight pack the cars behind go without.
function labelCars(cars, at, keepOff) {
  const taken = [];
  const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
  const dots = cars.map(r => { const p = at(r.lap_pos); return [Math.round(p[0]), Math.round(p[1])]; });
  dots.forEach(d => taken.push([d[0] - 1, d[1] - 1, 4, 4]));
  if (keepOff) keepOff.forEach(b => taken.push(b));
  cars.forEach((r, i) => {
    const d = dots[i], w = textW(r.tla) - 1, h = 7;
    const spots = [[d[0] + 4, d[1] - 3], [d[0] - 3 - w, d[1] - 3], [d[0] - Math.round(w / 2), d[1] - 10],
                   [d[0] - Math.round(w / 2), d[1] + 5]];
    for (const s of spots) {
      const box = [s[0] - 1, s[1] - 1, w + 2, h + 2];
      if (s[0] < 0 || s[1] < 12 || s[0] + w > 183 || s[1] + h > 143) continue;
      if (taken.some((b, k) => k !== i && hit(box, b))) continue;
      taken.push(box);
      drawText(s[0], s[1], r.tla, i === 0 ? C.amber : C.text);
      return;
    }
  });
}

/* ---------- the car map, flashed up during a session ---------- */

// Every MAP_EVERY_MS for MAP_MS, when the session's track and the cars'
// places on it (from the mini-sectors they've passed) are known.
function carMapDue(t) {
  if (!t.map || !CFG.MAP_MS) return false;
  // only while the session runs (a race's formation lap too): before it
  // (on the grid, in the garage) and
  // after the flag every car sits where it last crossed a timing point,
  // piled up in one or two spots
  if (t.status !== 'Started' && !t.formation) return false;
  if (!t.rows.some(r => r.lap_pos != null && !r.in_pit)) return false;
  return Date.now() % CFG.MAP_EVERY_MS < CFG.MAP_MS;
}

function buildCarMapFrame(data) {
  const t = data.timing;
  page(true);
  clear();
  drawText(0, 1, fit(`${t.meeting} ${t.session}`, 30), C.text);
  if (t.type === 'Race' && t.laps) drawRight(W - 1, 1, `LAP ${orIf(t.lap, 0)}/${t.laps}`, C.amber);
  else if (remainingNow() != null) drawRight(W - 1, 1, fmtClock(remainingNow()), C.amber);
  hLine(10, C.faint);

  const at = drawMap(t.map, 2, 13, 188, 139, C.faint);
  const startBox = drawStartLine(at, 2, 13, 188, 139);
  const onTrack = t.rows.filter(r => r.lap_pos != null && !r.in_pit && !isOut(t, r) && !r.out);
  // back markers first, so the leaders are drawn on top
  onTrack.slice().reverse().forEach(r => {
    const p = at(r.lap_pos);
    fillRect(Math.round(p[0]) - 1, Math.round(p[1]) - 1, 4, 4, r.stopped ? C.red : hex(r.colour));
  });
  labelCars(onTrack, at, startBox);

  // the order down the side, top ten
  t.rows.slice(0, 10).forEach((r, i) => {
    const y = 15 + i * T_PITCH;
    if (!teamLogoDrawn(r.team, 198, y - 1)) fillRect(201, y, 2, 7, hex(r.colour));
    drawRight(221, y, orIf(r.pos, '-'), C.dim);
    drawText(227, y, r.tla, r.in_pit ? C.cyan : i === 0 ? C.amber : C.text);
  });
  const pit = t.rows.filter(r => r.in_pit && !isOut(t, r)).length;
  if (pit) drawRight(W - 1, H - 9, `${pit} IN PIT`, C.cyan);
}

function buildTrackFrame(idle) {
  const n = idle.next, h = idle.track, m = idle.map;
  const place = `${n.locality}, ${n.country}`.toUpperCase();
  if (drawFlag(n.flag, 0, 1)) drawText(FLAG_W + 4, 1, fit(place, 27), C.dim);
  else drawText(0, 1, fit(place, 30), C.dim);
  drawRight(W - 1, 1, m && m.length_m ? `${(m.length_m / 1000).toFixed(3)} KM` : 'THE TRACK', C.dim);
  drawCentered(12, fit(n.circuit.toUpperCase(), 42), C.text);
  hLine(21, C.faint);
  const bottom = idle.forecast && idle.forecast.length ? 120 : H;

  if (m) {
    // map on the left, the track's history down the right
    drawStartLine(drawMap(m, 2, 25, 146, bottom - 28), 2, 25, 146, bottom - 28);
    const x = 156;
    if (h) {
      drawText(x, 26, `FIRST GP ${h.first}`, C.dim);
      if (h.count > 1) drawText(x, 36, `${h.count} RACES HERE`, C.dim);
      if (h.most_wins) {
        drawText(x, 50, 'MOST WINS', C.dim);
        drawText(x, 60, fit(`${h.most_wins.driver} ${h.most_wins.wins}`, 16), C.amber);
      }
      drawText(x, 74, 'LAST WINNERS', C.dim);
      h.recent.slice(0, bottom > 130 ? 5 : 4).forEach((r, i) => {
        const y = 84 + i * 9;
        drawText(x, y, r.season, C.dim);
        fillRect(x + 28, y, 2, 7, hex(TEAM_COLOURS[r.team]));
        drawText(x + 34, y, r.code, C.text);
      });
    } else {
      drawText(x, 26, 'FIRST GP HERE', C.amber);
    }
  } else if (h) {
    drawCentered(27, h.count > 1 ? `FIRST GP HERE ${h.first}   ${h.count} RACES` : `FIRST GP HERE ${h.first}`, C.dim);
    if (h.most_wins) drawCentered(39, `MOST WINS  ${h.most_wins.driver} ${h.most_wins.wins}`, C.amber);
    drawCentered(56, 'RECENT WINNERS', C.dim);
    h.recent.forEach((r, i) => {
      const y = 68 + i * 10;
      drawText(94, y, r.season, C.dim);
      fillRect(124, y, 2, 7, hex(TEAM_COLOURS[r.team]));
      drawText(130, y, r.code, C.text);
    });
  } else {
    drawCentered(56, 'FIRST GP HERE', C.amber, 2);
  }

  if (bottom < H) {
    hLine(bottom + 1, C.faint);
    const parts = idle.forecast.map(f => `${f.day} ${orIf(f.high, '--')}C ${orIf(f.rain, '--')}%`);
    drawCentered(bottom + 7, parts.join('   '), C.text);
  }
}

// The track in numbers: a label and a double-size value to a row.
function buildFactsFrame(idle) {
  const n = idle.next, f = idle.facts;
  const name = n.name.toUpperCase().replace(' GRAND PRIX', ' GP');
  if (drawFlag(n.flag, 0, 1)) drawText(FLAG_W + 4, 1, fit(name, 26), C.text);
  else drawText(0, 1, fit(name, 28), C.text);
  drawRight(W - 1, 1, 'TRACK FACTS', C.dim);
  hLine(12, C.faint);
  const rows = [];
  if (f.length_m) rows.push(['LENGTH', `${(f.length_m / 1000).toFixed(3)} KM`, C.text]);
  if (f.laps) {
    rows.push(['LAPS', f.laps, C.text]);
    rows.push(['DISTANCE', `${Math.round(f.laps * f.length_m / 1000)} KM`, C.text]);
  }
  if (f.record) {
    rows.push(['LAP RECORD', f.record.time, C.purple]);
    rows.push(['SET BY', `${f.record.driver} ${f.record.season}`, C.text, f.record.team]);
  }
  if (f.winner) rows.push(['LAST WINNER', `${f.winner.driver} ${f.winner.season}`, C.amber, f.winner.team]);
  const step = 21, top = 18 + Math.round((6 - rows.length) * step / 2);
  rows.forEach((r, i) => {
    const y = top + i * step;
    const scale = textW(r[1], 2) > W - 76 ? 1 : 2;
    const dy = scale === 1 ? 4 : 0;
    drawText(0, y + 4, r[0], C.dim);
    drawRight(W - 1, y + dy, r[1], r[2], scale);
    if (TEAM_COLOURS[r[3]]) fillRect(W - 1 - textW(r[1], scale) - 6, y, 3, 14, hex(TEAM_COLOURS[r[3]]));
  });
}

// Jolpica's team ids to livery colours, for the history pages; the feed and
// the standings carry their own
const TEAM_COLOURS = {
  mercedes: '00D7B6', ferrari: 'ED1131', red_bull: '4781D7', mclaren: 'F47600',
  rb: '6C98FF', alpine: '00A1E8', haas: '9C9FA2', audi: 'F50537', sauber: 'F50537',
  williams: '1868DB', aston_martin: '229971', cadillac: '909090',
};

function buildSprintFrame(idle) {
  drawText(0, 1, fit(idle.next.name.toUpperCase().replace(' GRAND PRIX', ' GP'), 30), C.text);
  drawRight(W - 1, 1, 'SPRINT', C.dim);
  hLine(21, C.faint);
  idle.sprint.slice(0, ROWS * 2).forEach((r, i) => {
    const x0 = COL_X[i < ROWS ? 0 : 1], y = ROW_Y0 + (i % ROWS) * ROW_PITCH;
    favStrip(r.code, x0 + 3, y - 1, 116, 9);
    fillRect(x0, y, 2, 7, hex(r.colour));
    drawRight(x0 + 15, y, r.pos, C.text);
    drawFlag(r.flag, x0 + 19, y);
    drawText(x0 + 32, y, r.code, i === 0 ? C.amber : C.text);
    if (r.points) drawRight(x0 + 62, y, r.points, C.green);
    drawRight(x0 + 117, y, fit(r.result, 8), i === 0 ? C.amber : C.dim);
  });
}

function buildQualiFrame(idle) {
  drawText(0, 1, fit(idle.next.name.toUpperCase().replace(' GRAND PRIX', ' GP'), 26), C.text);
  drawRight(W - 1, 1, 'QUALIFYING', C.dim);
  hLine(21, C.faint);
  idle.quali.slice(0, ROWS * 2).forEach((q, i) => {
    const x0 = COL_X[i < ROWS ? 0 : 1], y = ROW_Y0 + (i % ROWS) * ROW_PITCH;
    favStrip(q.code, x0 + 3, y - 1, 116, 9);
    fillRect(x0, y, 2, 7, hex(q.colour));
    drawRight(x0 + 15, y, orIf(q.pos, '-'), C.text);
    drawFlag(q.flag, x0 + 19, y);
    drawText(x0 + 32, y, q.code, i === 0 ? C.purple : C.text);
    drawRight(x0 + 117, y, fit(q.time, 9), i === 0 ? C.purple : C.dim);
  });
}

const TODAY_KIND = {
  title: ['TITLE', C.amber], first: ['1ST WIN', C.green], win: ['WIN', C.cyan], born: ['BORN', C.dim],
};

function buildTodayFrame(idle) {
  const t = idle.today;
  drawText(0, 1, t.title, C.text);
  drawRight(W - 1, 1, t.date, C.dim);
  hLine(21, C.faint);
  t.items.slice(0, ROWS).forEach((r, i) => {
    const y = ROW_Y0 + i * ROW_PITCH;
    const k = TODAY_KIND[r.kind] || TODAY_KIND.win;
    drawText(0, y, r.year, C.dim);
    drawText(30, y, k[0], k[1]);
    if (TEAM_COLOURS[r.team]) fillRect(74, y, 2, 7, hex(TEAM_COLOURS[r.team]));
    const x = 80, room = Math.floor((W - x) / CHAR_W);
    const who = fit(r.who, room);
    drawText(x, y, who, C.text);
    const left = room - who.length - 1;
    if (r.what && left > 3) drawText(x + textW(who) + CHAR_W, y, fit(r.what, left), r.kind === 'born' ? C.amber : C.dim);
  });
}

// word-wrap to whole lines of n characters
function wrapText(text, n) {
  const lines = [];
  let line = '';
  for (const word of String(text).split(' ')) {
    if (line && line.length + 1 + word.length > n) { lines.push(line); line = ''; }
    line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

function buildStoryFrame(idle) {
  const st = idle.today.story;
  drawText(0, 1, fit(st.head, 30), C.text);
  drawRight(W - 1, 1, idle.today.title === 'ON THIS DAY' ? idle.today.date : 'THIS WEEK', C.dim);
  hLine(21, C.faint);
  const lines = wrapText(st.text.toUpperCase(), Math.floor(W / CHAR_W));
  const max = 12;
  if (lines.length > max) { lines.length = max; lines[max - 1] = fit(lines[max - 1], 39) + '...'; }
  lines.forEach((l, i) => drawText(0, 25 + i * 10, l, C.text));
}

function buildIdleFrame(idle, pageIdx) {
  clear();
  const pages = idlePages(idle);
  if (!pages.length) return buildMessageFrame(['RACEBOARD', 'waiting for data']);
  const page = pages[pageIdx % pages.length];
  if (page === 'next') buildNextFrame(idle.next);
  else if (page === 'drivers') buildDriversFrame(idle);
  else if (page === 'teams') buildTeamsFrame(idle);
  else if (page === 'track') buildTrackFrame(idle);
  else if (page === 'facts') buildFactsFrame(idle);
  else if (page === 'quali') buildQualiFrame(idle);
  else if (page === 'sprint') buildSprintFrame(idle);
  else if (page === 'today') buildTodayFrame(idle);
  else if (page === 'story') buildStoryFrame(idle);
  else if (page === 'moto_next') buildNextFrame(idle.motogp.next);
  else if (page === 'moto_riders') drawStandings('MOTOGP STANDINGS', idle.motogp.standings_round, idle.motogp.standings);
  else if (page === 'moto_last') drawResult(`MOTOGP ${idle.motogp.result.name}`, idle.motogp.result.rows);
  else if (page === 'indy_next') buildNextFrame(idle.indycar.next);
  else if (page === 'indy_drivers') drawStandings('INDYCAR STANDINGS', idle.indycar.standings_round, idle.indycar.standings);
  else if (page === 'indy_last') drawResult(`INDYCAR ${idle.indycar.result.name}`, idle.indycar.result.rows);
  else buildLastFrame(idle);
}

function buildMessageFrame(lines) {
  clear();
  const top = Math.round((H - lines.length * 20) / 2);
  lines.forEach((l, i) => drawCentered(top + i * 20, l, i ? C.dim : C.text, i ? 1 : 2));
}

/* ---------- full-screen alerts ---------- */

const FLAG_ALERT = {
  sc: { lines: ['SAFETY CAR'], colour: C.yellow },
  vsc: { lines: ['VIRTUAL', 'SAFETY CAR'], colour: C.yellow },
  red: { lines: ['RED FLAG'], colour: C.red, note: 'SESSION STOPPED' },
  green: { lines: ['GREEN FLAG'], colour: C.green, note: 'TRACK CLEAR' },
};

// A band across the top of an alert (h LEDs of the page) and, given, one
// across the bottom, both run out to the panel's edges past the page.
function edgeBands(top, bottom, draw) {
  const padTop = (FH - PAGE_H) >> 1, padBottom = FH - PAGE_H - padTop;
  page(true);
  draw(0, top + padTop);
  if (bottom) draw(FH - bottom - padBottom, bottom + padBottom);
  page(false);
}

// solid bands top and bottom: as loud as a full fill, a third of the LEDs
function bands(colour) {
  edgeBands(22, 22, (y, h) => fillRect(0, y, W, h, colour));
}

function chequer(y0, h) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = 0; x < W; x++) if (((x >> 3) + ((y - y0) >> 3)) % 2 === 0) setPx(x, y, C.white);
  }
}

// draw parts of one line in their own colours, centred as a whole
function drawLine(y, parts, scale = 1) {
  let x = Math.round((W - parts.reduce((w, p) => w + textW(p[0], scale), 0)) / 2);
  for (const [t, c] of parts) x += drawText(x, y, t, c, scale);
}

function buildAlertFrame(e) {
  clear();
  if (e.kind === 'overtake') {
    edgeBands(20, 0, (y, h) => fillRect(0, y, W, h, C.amber));
    drawCentered(3, 'OVERTAKE', C.black, 2);
    drawCentered(34, e.tla, hex(e.colour), 4);
    drawCentered(76, `P${e.pos}`, C.text, 2);
    drawLine(102, [['PASSES ', C.dim], [e.passed, hex(e.passed_colour)]], 2);
    if (e.lap) drawCentered(134, `LAP ${e.lap}`, C.dim);
  } else if (e.kind === 'battle') {
    edgeBands(20, 0, (y, h) => fillRect(0, y, W, h, C.cyan));
    drawCentered(3, `BATTLE FOR P${e.pos}`, C.black, 2);
    const y = 42;
    drawText(Math.round(64 - textW(e.ahead, 4) / 2), y, e.ahead, hex(e.ahead_colour), 4);
    drawText(Math.round(192 - textW(e.behind, 4) / 2), y, e.behind, hex(e.behind_colour), 4);
    drawCentered(y + 9, 'VS', C.dim, 2);
    drawCentered(90, `${Number(e.gap).toFixed(1)}S`, C.amber, 3);
    if (e.lap) drawCentered(124, `LAP ${e.lap}`, C.dim);
  } else if (e.kind === 'flag') {
    const f = FLAG_ALERT[e.flag] || FLAG_ALERT.green;
    bands(f.colour);
    const top = f.lines.length === 1 ? 52 : 38;
    f.lines.forEach((l, i) => drawCentered(top + i * 32, l, f.colour, 3));
    if (f.note) drawCentered(98, f.note, C.text);
  } else if (e.kind === 'chequered') {
    edgeBands(24, 24, chequer);
    drawCentered(36, 'CHEQUERED FLAG', C.text, 2);
    if (e.tla) {
      if (e.race) drawLine(68, [[e.tla, hex(e.colour)], [' WINS', C.text]], 3);
      else drawLine(72, [['P1  ', C.dim], [e.tla, hex(e.colour)]], 3);
    }
  }
}

let alertSeen = null;          // highest alert id already taken
const alertQueue = [];
let alertShown = null, alertUntil = 0;

function takeAlerts(list) {
  const ids = (list || []).map(e => e.id);
  // a screen that just opened shouldn't replay the last two minutes
  if (alertSeen === null) { alertSeen = ids.length ? Math.max(...ids) : 0; return; }
  for (const e of list || []) {
    if (e.id <= alertSeen) continue;
    alertSeen = e.id;
    alertQueue.push(e);
  }
  while (alertQueue.length > CFG.ALERT_QUEUE) alertQueue.shift();
}

function currentAlert() {
  const now = Date.now();
  if (alertShown && now < alertUntil) return alertShown;
  alertShown = alertQueue.shift() || null;
  alertUntil = now + CFG.ALERT_MS;
  return alertShown;
}

/* ---------- data + cycling ---------- */

let data = null;
let linkDown = false;
let build = null;
let receivedAt = 0;
let fieldIdx = 0, pageIdx = 0, rcIdx = 0;
let lastField = Date.now(), lastPage = Date.now(), lastRc = Date.now();
let lastMode = null;

// The session clock only arrives with each poll; count it down in between.
function remainingNow() {
  const t = data && data.timing;
  if (!t || t.remaining_s == null) return null;
  if (t.status !== 'Started') return t.remaining_s;
  return Math.max(0, t.remaining_s - Math.floor((Date.now() - receivedAt) / 1000));
}

// Seconds to the session's start, counted down between polls; 0 once it's due.
function startsInNow() {
  const t = data && data.timing;
  if (!t || !t.starts_in_s) return 0;
  return Math.max(0, t.starts_in_s - Math.floor((Date.now() - receivedAt) / 1000));
}

async function poll() {
  try {
    const res = await fetch('/api/board', { cache: 'no-store' });
    const next = await res.json();
    // a cast page never reloads on its own; pick up a new build when it lands
    if (next.build) {
      // a new address, so the page itself can't come from the browser's cache
      if (build && next.build !== build) { location.replace(location.pathname + '?build=' + next.build); return; }
      build = next.build;
    }
    data = next;
    receivedAt = Date.now();
    takeAlerts(next.alerts);
    linkDown = false;
    if (data.mode !== lastMode) { lastMode = data.mode; pageIdx = 0; fieldIdx = 0; }
  } catch (e) {
    linkDown = true;
  }
  paint();
}

function tick() {
  const now = Date.now();
  if (now - lastField >= CFG.FIELD_MS) { fieldIdx++; lastField = now; }
  const pages = data && data.mode === 'idle' && data.idle ? idlePages(data.idle) : [];
  const hold = pages[pageIdx % (pages.length || 1)] === 'story' ? 2 : 1;   // a paragraph takes longer to read
  if (now - lastPage >= option('page_s', 12) * 1000 * hold) { pageIdx++; lastPage = now; }
  if (now - lastRc >= CFG.RC_MS) { rcIdx++; lastRc = now; }
  paint();
}

function paint() {
  page(false);   // the tower and the car map take the whole panel themselves
  if (linkDown && !data) buildMessageFrame(['NO LINK', 'backend down']);
  else if (!data) buildMessageFrame(['...']);
  else if (linkDown) buildMessageFrame(['NO LINK', 'backend down']);
  else if (currentAlert()) buildAlertFrame(alertShown);
  else if (data.mode === 'timing' && data.timing && carMapDue(data.timing)) buildCarMapFrame(data);
  else if (data.mode === 'timing' && data.timing) buildTimingFrame(data, fieldIdx, rcIdx);
  else buildIdleFrame(data.idle, pageIdx);
  // dimmed as a whole, by RACEBOARD_BRIGHTNESS or the night hours
  const level = String(option('brightness', 100) / 100);
  if (cvs.style.opacity !== level) cvs.style.opacity = level;
  render();
}

addEventListener('resize', layoutCanvas);
layoutCanvas();
paint();
poll();
setInterval(poll, CFG.POLL_MS);
setInterval(tick, 500);
