// The standing image: a round hatch in a painted hull. One four-colour stripe
// runs over hull and rings alike and every ring carries its own piece of it, so
// the paint only lines up when the rings do. Canvas 2D, no dependencies.
//
// Coordinates are hull units around the hub; the rim is 430 across the radius.
// Nothing is drawn while nothing moves, so a resting hatch costs nothing.
export const RIM = 430, HUB = 90
const TAU = Math.PI * 2, FAR = 9000, ARC = { x: -235, y: -334 }, INNER = 318, BAND = 45, SLANT = Math.tan((20 * Math.PI) / 180)
export const RINGS = [[96, 158], [164, 214], [220, 286], [292, 338], [344, 408]]
const DARK_RING = 2, BOLT_RING = 3, SCALE_RING = 4, GRIP_RING = 1
export const SATELLITE_RADIUS = (RINGS[BOLT_RING][0] + RINGS[BOLT_RING][1]) / 2
export const NOTCH = TAU / 24
// Rings are heavy and sprung: quick, a small overshoot, a dead stop.
const SPRING = 150, DAMPING = 15, REST = 0.0004, LATCH_S = 0.34, SLOWEST_FRAME_MS = 100
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v)), whole = a => Math.round(a / TAU) * TAU

function stripe(g, bands) {
  bands.forEach((color, i) => {
    const a = INNER + i * BAND, b = a + BAND + 0.6
    g.beginPath(); g.moveTo(-FAR, ARC.y + a); g.lineTo(ARC.x, ARC.y + a); g.arc(ARC.x, ARC.y, a, Math.PI / 2, 0, true); g.lineTo(ARC.x + a, -FAR)
    g.lineTo(ARC.x + b, -FAR); g.lineTo(ARC.x + b, ARC.y); g.arc(ARC.x, ARC.y, b, 0, Math.PI / 2); g.lineTo(-FAR, ARC.y + b); g.closePath(); g.fillStyle = color; g.fill()
  })
}
function ringDetail(g, i, [a, b], ink) {
  const each = (n, draw, from = 0) => { for (let k = 0; k < n; k++) { g.save(); g.rotate((k / n) * TAU + from); draw(k); g.restore() } }
  g.fillStyle = g.strokeStyle = ink
  if (i === GRIP_RING) each(6, () => g.fillRect((a + b) / 2 - 5, -22, 10, 44), 0.26)
  if (i === BOLT_RING) each(24, () => { g.beginPath(); g.arc((a + b) / 2, 0, 5, 0, TAU); g.fill() })
  if (i !== SCALE_RING) return
  g.lineWidth = 2; each(180, k => { g.beginPath(); g.moveTo(b - 2, 0); g.lineTo(b - 2 - (k % 15 ? (k % 5 ? 6 : 11) : 20), 0); g.stroke() })
  g.font = "700 15px 'Archivo Variable'"; g.textAlign = 'center'; each(12, k => g.fillText(String(k * 30).padStart(3, '0'), 0, -b + 40))
}

export function createHatch(canvas, { palette, layout, onFrame }) {
  const g = canvas.getContext('2d')
  let w = 0, h = 0, dpr = 1, place = { x: 0, y: 0, r: 1 }, cost = 0, frame = 0, last = 0, running = false, dirty = true, latch = 0, latchAge = LATCH_S
  const turn = [0, 0, 0, 0, 0], speed = [0, 0, 0, 0, 0], goal = [0, 0, 0, 0, 0]
  let held = -1, next = 0

  function resize() {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    w = box.width; h = box.height; dpr = Math.min(2, devicePixelRatio || 1); place = layout(w, h)
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); draw()
  }
  function hull() {
    const p = palette, s = place.r / RIM, step = 60 * s
    g.strokeStyle = g.fillStyle = p.seam; g.lineWidth = Math.max(1, 2 * s)
    for (const y of [place.y - 336 * s, place.y + 336 * s]) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); for (let x = (place.x % step) - step; x < w + step; x += step) for (const side of [-12, 12]) { g.beginPath(); g.arc(x, y + side * s, 3 * s, 0, TAU); g.fill() } }
    for (const x of [place.x, place.x + 472 * s, place.x - 472 * s]) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke() }
    if (place.field === undefined) return
    // The interface's ground: ink, cut on the slant, with a red edge.
    const cut = (x, color) => { const lean = SLANT * h / 2; g.beginPath(); g.moveTo(x + lean, 0); g.lineTo(w + 2, 0); g.lineTo(w + 2, h); g.lineTo(x - lean, h); g.closePath(); g.fillStyle = color; g.fill() }
    cut(place.field - 52 * s, p.bands[3]); cut(place.field, p.ink)
  }
  function draw() {
    if (!w) return
    const p = palette, s = place.r / RIM, disc = (r, color) => { g.beginPath(); g.arc(0, 0, r, 0, TAU); g.fillStyle = color; g.fill() }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = p.hull; g.fillRect(0, 0, w, h); hull()
    g.translate(place.x, place.y); g.scale(s, s); stripe(g, p.bands)
    // One hard shadow, then a hairline of hull colour so the rim stays readable on it.
    g.save(); g.translate(20, 24); disc(430, p.shadow); g.restore(); disc(434, p.hull); disc(428, p.ink)
    for (let i = 0; i < 12; i++) { g.save(); g.rotate((i / 12) * TAU); g.fillStyle = p.ink; g.fillRect(420 + latch * 26, -17, 34, 34); g.fillStyle = p.hull; g.fillRect(434 + latch * 26, -3, 12, 6); g.restore() }
    RINGS.forEach(([a, b], i) => {
      g.save(); g.beginPath(); g.arc(0, 0, b, 0, TAU); g.arc(0, 0, a, 0, TAU, true); g.clip(); g.rotate(turn[i])
      g.fillStyle = p.rings[i]; g.fillRect(-440, -440, 880, 880); stripe(g, p.bands); ringDetail(g, i, [a, b], i === DARK_RING ? p.hull : p.ink); g.restore()
    })
    disc(HUB, p.hull); dirty = false
    onFrame?.({ ...place, satelliteTurn: turn[BOLT_RING], scale: s })
  }
  function step(dt) {
    const steps = Math.max(1, Math.ceil(dt / 0.012)), d = dt / steps
    for (let n = 0; n < steps; n++) for (let i = 0; i < 5; i++) if (i !== held) { speed[i] += ((goal[i] - turn[i]) * SPRING - speed[i] * DAMPING) * d; turn[i] += speed[i] * d }
    if (latchAge < LATCH_S) { latchAge = Math.min(LATCH_S, latchAge + dt); latch = Math.sin((latchAge / LATCH_S) * Math.PI) } else if (latch !== opened) latch = opened
  }
  let opened = 0
  const moving = () => dirty || held >= 0 || latchAge < LATCH_S || latch !== opened || turn.some((a, i) => Math.abs(goal[i] - a) > REST || Math.abs(speed[i]) > REST * 10)
  function wakeLoop() {
    if (!running || frame) return
    last = performance.now()
    frame = requestAnimationFrame(tick)
  }
  function tick(time) {
    frame = 0
    if (!running) return
    // Stop scheduling rAF while resting so the main thread truly goes idle.
    if (!moving()) { last = time; return }
    frame = requestAnimationFrame(tick)
    // Never take more than about a third of the main thread, whatever the machine.
    if (time - last < clamp(cost * 3, 0, SLOWEST_FRAME_MS)) return
    const dt = clamp((time - last) / 1000, 0.001, 0.1), started = performance.now(); last = time
    step(dt); draw(); cost += (performance.now() - started - cost) * 0.1
  }
  const settle = () => { goal.forEach((a, i) => { turn[i] = a; speed[i] = 0 }); latchAge = LATCH_S; latch = opened; draw() }
  return {
    resize,
    start() { if (running) return; running = true; dirty = true; wakeLoop() },
    // Stopped (paused, reduced motion, out of sight): show the state, not the way there.
    stop() { running = false; if (frame) { cancelAnimationFrame(frame); frame = 0 } settle() },
    setPalette(value) { palette = value; draw() },
    // Offsets from alignment, one per ring; 0 lines the ring up.
    /** @param {number[]} offsets @param {{ spin?: number; at?: number[] }} [options] */
    set(offsets, { spin = 0, at } = {}) { offsets.forEach((a, i) => { goal[i] = whole(turn[i]) + a + (i % 2 ? -1 : 1) * spin * TAU; if (at) turn[i] = at[i] }); dirty = true; if (running) wakeLoop(); else settle() },
    notch() { const i = next++ % 5; goal[i] += (i % 2 ? -1 : 1) * NOTCH * (3 - (i >> 1)); dirty = true; if (running) wakeLoop(); else settle() },
    knock() { if (running) { speed.forEach((_, i) => { speed[i] += (i % 2 ? -1 : 1) * (15 + i * 2) }); wakeLoop() } },
    pulse() { if (running) { latchAge = 0; wakeLoop() } },
    unlatch(on) { opened = on ? 1 : 0; dirty = true; if (running) wakeLoop(); else settle() },
    ringAt(x, y) { const r = Math.hypot(x - place.x, y - place.y) / (place.r / RIM); return RINGS.findIndex(([a, b]) => r >= a - 3 && r <= b + 3) },
    grab(i) { held = i; speed[i] = 0; wakeLoop() },
    drag(angle, dt) { if (held < 0) return; turn[held] += angle; speed[held] = clamp(angle / Math.max(0.006, dt), -14, 14); dirty = true; if (running) wakeLoop(); else draw() },
    release() { if (held < 0) return; goal[held] = Math.round((turn[held] + speed[held] * 0.22) / NOTCH) * NOTCH; held = -1; dirty = true; if (running) wakeLoop(); else settle() }
  }
}
