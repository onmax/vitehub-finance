// A packed "cell chart": each item is a soft cell pressed against its neighbours inside a gooey membrane. Plain SVG and a
// small physics loop, no chart library. `set` animates to new items; `split` and `merge` grow children out of a cell
// and fold them back into it.

export interface CellItem {
  id: string
  name: string
  sub?: string
  value: number
  /** Multiplies the radius, so drilled-in children read at a useful size. */
  boost?: number
  /** 0–1: a fill level drawn inside the cell from the bottom. */
  level?: number
  /** Classes for the cell's shape, its label and its fill level (Tailwind `fill-*`). */
  shapeClass?: string
  inkClass?: string
  levelClass?: string
  /** Extra classes on the cell's group, such as `dim` or `warn`. */
  cls?: string
  /** Key into `groups`: which centre the cell is pulled to. */
  group?: string
}

export interface CellChartOptions {
  id: string
  width: number
  height: number
  gap?: number
  pad?: number
  rimW?: number
  minR?: number
  density?: number
  gravity?: number
  exp?: number
  squish?: number
  goo?: number
  fontMax?: number
  maxScale?: number
  groups?: Record<string, { x: number; y: number }>
  onSelect?: (item: CellItem) => void
  onHover?: (item: CellItem | null) => void
}

interface Node {
  id: string
  data: CellItem
  x: number; y: number; px: number; py: number; vx: number; vy: number
  r: number; tr: number; fill: number; tf: number; gx: number; gy: number
  dying?: boolean
  mergeTo?: string | null
  rimC: SVGCircleElement; memC: SVGCircleElement; clip: SVGClipPathElement; clipPath: SVGPathElement
  g: SVGGElement; title: SVGTitleElement; shape: SVGPathElement; level: SVGRectElement
  text: SVGTextElement; t1: SVGTSpanElement; t2: SVGTSpanElement
}

const NS = "http://www.w3.org/2000/svg"
const ANGLES = 64
const SMOOTH = 3
const WARMUP_STEPS = 600
const CALM_STEPS = 31

export function createCellChart(svg: SVGSVGElement, options: CellChartOptions) {
  const o = { gap: 4, pad: 10, rimW: 2, minR: 15, density: 0.74, gravity: 0.016, exp: 0.42, squish: 0.1, goo: 9, fontMax: 14, maxScale: 1, ...options }
  const W = o.width, H = o.height, P = o.id
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches
  const mk = <K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number> = {}, parent?: Element) => {
    const el = document.createElementNS(NS, name)
    for (const key in attrs) el.setAttribute(key, String(attrs[key]))
    parent?.appendChild(el)
    return el
  }
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`)
  svg.replaceChildren()
  const defs = mk("defs", {}, svg)
  const filter = mk("filter", { id: `${P}-goo`, x: -W, y: -H, width: 3 * W, height: 3 * H, filterUnits: "userSpaceOnUse" }, defs)
  mk("feGaussianBlur", { in: "SourceGraphic", stdDeviation: o.goo, result: "b" }, filter)
  mk("feColorMatrix", { in: "b", mode: "matrix", values: "1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 24 -11" }, filter)
  const view = mk("g", {}, svg)
  const rimG = mk("g", { class: "cc-rim", filter: `url(#${P}-goo)` }, view)
  const memG = mk("g", { class: "cc-mem", filter: `url(#${P}-goo)` }, view)
  const cellsG = mk("g", {}, view)
  const nodes = new Map<string, Node>()
  const cam = { s: 1, x: 0, y: 0 }
  let raf = 0, calm = 0, hoverId: string | null = null, highlighted = new Set<string>()
  const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-")

  function make(d: CellItem): Node {
    const clipId = `${P}-clip-${slug(d.id)}`
    const clip = mk("clipPath", { id: clipId }, defs)
    const g = mk("g", { tabindex: 0, role: "button" }, cellsG)
    const text = mk("text", { class: "cc-label", "text-anchor": "middle" })
    const n: Node = {
      id: d.id, data: d, x: W / 2, y: H / 2, px: 0, py: 0, vx: 0, vy: 0, r: 0, tr: 0, fill: 0, tf: 0, gx: W / 2, gy: H / 2,
      rimC: mk("circle", {}, rimG), memC: mk("circle", {}, memG), clip, clipPath: mk("path", {}, clip),
      g, title: mk("title", {}, g), shape: mk("path", {}, g), level: mk("rect", { "clip-path": `url(#${clipId})` }, g),
      text, t1: mk("tspan", { class: "cc-name" }, text), t2: mk("tspan", { class: "cc-sub" }, text),
    }
    g.appendChild(text)
    g.addEventListener("pointerenter", () => hover(n.id))
    g.addEventListener("pointerleave", () => hover(null))
    g.addEventListener("click", () => !n.dying && o.onSelect?.(n.data))
    g.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return
      event.preventDefault()
      if (!n.dying) o.onSelect?.(n.data)
    })
    return n
  }
  function drop(n: Node) {
    for (const el of [n.rimC, n.memC, n.clip, n.g]) el.remove()
    nodes.delete(n.id)
  }
  function paint(n: Node) {
    const lit = hoverId === n.id || highlighted.has(n.id)
    n.g.setAttribute("class", ["cc-cell", n.data.cls, n.dying && "cc-leaving", lit && "cc-lit"].filter(Boolean).join(" "))
    n.shape.setAttribute("class", `cc-shape ${n.data.shapeClass ?? ""}`)
    n.level.setAttribute("class", `cc-level ${n.data.levelClass ?? ""}`)
    n.text.setAttribute("class", `cc-label ${n.data.inkClass ?? ""}`)
  }
  function hover(id: string | null) {
    if (hoverId === id) return
    hoverId = id
    for (const n of nodes.values()) paint(n)
    o.onHover?.(id ? nodes.get(id)?.data ?? null : null)
    wake()
  }

  function set(items: CellItem[], how: { split?: { from: string; into: string[] }; merge?: { from: string[]; into: string } } = {}) {
    const raw = items.map((d) => Math.pow(Math.max(d.value, 0), o.exp) * (d.boost ?? 1))
    const R = Math.sqrt(raw.reduce((a, b) => a + b * b, 0) / o.density) || 1
    const k = (Math.min(W, H) / 2 - o.pad - 4) / R
    const keep = new Set(items.map((d) => d.id))
    const first = nodes.size === 0
    const spawn = new Map<string, { x: number; y: number }>()
    const source = how.split && nodes.get(how.split.from)
    if (how.split && source) how.split.into.forEach((id, i, all) => {
      const a = i * 2.39996, rad = source.r * 0.55 * Math.sqrt((i + 0.5) / all.length)
      spawn.set(id, { x: source.x + Math.cos(a) * rad, y: source.y + Math.sin(a) * rad })
    })
    if (how.merge) {
      let w = 0, x = 0, y = 0
      for (const id of how.merge.from) {
        const m = nodes.get(id)
        if (!m) continue
        const q = m.r * m.r + 1
        w += q; x += m.x * q; y += m.y * q
      }
      if (w) spawn.set(how.merge.into, { x: x / w, y: y / w })
    }
    for (const n of nodes.values()) if (!keep.has(n.id)) {
      n.dying = true; n.tr = 0; n.tf = 0
      if (how.merge?.from.includes(n.id)) n.mergeTo = how.merge.into
      paint(n)
    }
    let fresh = 0
    items.forEach((d, i) => {
      let n = nodes.get(d.id)
      if (n?.dying) { n.dying = false; n.mergeTo = null }
      const group = d.group ? o.groups?.[d.group] : undefined
      const gx = W * (group?.x ?? 0.5), gy = H * (group?.y ?? 0.5)
      if (!n) {
        n = make(d)
        nodes.set(d.id, n)
        const at = spawn.get(d.id)
        if (at) { n.x = at.x; n.y = at.y }
        else {
          const a = fresh * 2.39996, rad = Math.sqrt(fresh) * R * k * 0.32
          n.x = gx + Math.cos(a) * rad; n.y = gy + Math.sin(a) * rad
          fresh++
        }
      }
      n.data = d; n.gx = gx; n.gy = gy
      n.tr = Math.max(o.minR, raw[i]! * k)
      n.tf = Math.min(1, Math.max(0, d.level ?? 0))
      n.title.textContent = d.sub ? `${d.name} · ${d.sub}` : d.name
      n.g.setAttribute("aria-label", d.sub ? `${d.name}, ${d.sub}` : d.name)
      paint(n)
      cellsG.appendChild(n.g) // DOM order follows item order, so Tab follows the list
    })
    if (first || reduce) {
      for (const n of nodes.values()) { n.r = n.tr; n.fill = n.tf; if (n.dying) drop(n) }
      // Count the last warm-up steps too. The camera snaps, so only the cells can still be moving.
      let settled = true
      for (let i = 0; i < WARMUP_STEPS; i++) {
        const energy = step()
        if (i < WARMUP_STEPS - CALM_STEPS) continue
        if (!isCalm(energy)) settled = false
        // A large cluster can mask one moving cell in the total energy.
        for (const n of nodes.values()) if (n.vx || n.vy) settled = false
      }
      render(true)
      if (reduce || settled) return
    }
    wake()
  }

  function step() {
    let energy = 0
    for (const n of nodes.values()) {
      const target = n.tr * (n.id === hoverId && !n.dying ? 1.03 : 1)
      const dr = (target - n.r) * 0.14; n.r += dr; energy += Math.abs(dr)
      const df = (n.tf - n.fill) * 0.1; n.fill += df; energy += Math.abs(df) * 40
      const m = n.mergeTo ? nodes.get(n.mergeTo) : undefined
      if (m) { n.vx += (m.x - n.x) * 0.05; n.vy += (m.y - n.y) * 0.05 }
      else { n.vx += (n.gx - n.x) * o.gravity; n.vy += (n.gy - n.y) * o.gravity }
      n.px = n.x; n.py = n.y
      n.x += n.vx; n.y += n.vy
    }
    const live = [...nodes.values()].filter((n) => !n.mergeTo && n.r > 0.3)
    for (let it = 0; it < 3; it++) for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!, b = live[j]!
      let dx = b.x - a.x, dy = b.y - a.y
      const min = (a.r + b.r) * (1 - o.squish) + o.gap
      // Most pairs are far apart, and `Math.hypot` is slow. The margin leaves close calls to the exact check below.
      if (dx * dx + dy * dy > min * min * 1.001) continue
      let d = Math.hypot(dx, dy)
      if (d < 0.01) { dx = 0.01 * (i - j); dy = 0.01; d = Math.hypot(dx, dy) }
      if (d >= min) continue
      const overlap = (min - d) * 0.6, wa = (b.r * b.r) / (a.r * a.r + b.r * b.r + 1e-6)
      a.x -= (dx / d) * overlap * wa; a.y -= (dy / d) * overlap * wa
      b.x += (dx / d) * overlap * (1 - wa); b.y += (dy / d) * overlap * (1 - wa)
    }
    for (const n of nodes.values()) {
      // Velocity from the real displacement, with a little static friction so a settled cluster stops creeping.
      n.vx = (n.x - n.px) * 0.8; n.vy = (n.y - n.py) * 0.8
      if (Math.hypot(n.vx, n.vy) < 0.04) { n.vx = 0; n.vy = 0 }
      energy += Math.abs(n.x - n.px) + Math.abs(n.y - n.py)
    }
    for (const n of nodes.values()) if (n.dying && n.r < 0.4) drop(n)
    return energy
  }

  // The cell's outline: its circle cut by the power bisector with each touching neighbour, smoothed.
  function shapeOf(n: Node, live: Node[]) {
    const near = live.filter((m) => m !== n && !m.mergeTo && Math.hypot(m.x - n.x, m.y - n.y) < n.r + m.r + o.gap + 2)
    let a = new Float64Array(ANGLES), b = new Float64Array(ANGLES)
    for (let i = 0; i < ANGLES; i++) {
      const th = (i / ANGLES) * Math.PI * 2, ux = Math.cos(th), uy = Math.sin(th)
      let best = n.r
      for (const m of near) {
        const dx = m.x - n.x, dy = m.y - n.y, ud = ux * dx + uy * dy
        if (ud <= 0) continue
        const dd = Math.hypot(dx, dy)
        const s = (dd * dd + n.r * n.r - m.r * m.r) / (2 * dd) - o.gap / 2
        best = Math.min(best, (s * dd) / ud)
      }
      a[i] = Math.max(0, best)
    }
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < ANGLES; i++) {
        let sum = 0
        for (let k = -SMOOTH; k <= SMOOTH; k++) sum += a[(i + k + ANGLES) % ANGLES]!
        b[i] = Math.min(sum / (2 * SMOOTH + 1), n.r)
      }
      ;[a, b] = [b, a]
    }
    const pts: Array<[number, number]> = []
    let mean = 0
    for (let i = 0; i < ANGLES; i++) {
      const th = (i / ANGLES) * Math.PI * 2
      pts.push([n.x + Math.cos(th) * a[i]!, n.y + Math.sin(th) * a[i]!])
      mean += a[i]!
    }
    return { pts, rm: mean / ANGLES }
  }
  function pathOf(p: Array<[number, number]>) {
    const N = p.length, f = (v: number) => v.toFixed(1)
    let d = `M${f(p[0]![0])},${f(p[0]![1])}`
    for (let i = 0; i < N; i++) {
      const p0 = p[(i - 1 + N) % N]!, p1 = p[i]!, p2 = p[(i + 1) % N]!, p3 = p[(i + 2) % N]!
      d += `C${f(p1[0] + (p2[0] - p0[0]) / 6)},${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)},${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])},${f(p2[1])}`
    }
    return `${d}Z`
  }

  function render(snap = false) {
    const live = [...nodes.values()].filter((n) => n.r > 0.3)
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const n of live) if (!n.dying) {
      x0 = Math.min(x0, n.x - n.r - o.pad); x1 = Math.max(x1, n.x + n.r + o.pad)
      y0 = Math.min(y0, n.y - n.r - o.pad); y1 = Math.max(y1, n.y + n.r + o.pad)
    }
    let moved = 0
    if (x1 > x0) {
      const s = Math.min(o.maxScale, (W - 6) / (x1 - x0), (H - 6) / (y1 - y0))
      const tx = W / 2 - (s * (x0 + x1)) / 2, ty = H / 2 - (s * (y0 + y1)) / 2
      const l = snap ? 1 : 0.12
      moved = Math.abs(s - cam.s) * 200 + Math.abs(tx - cam.x) + Math.abs(ty - cam.y)
      cam.s += (s - cam.s) * l; cam.x += (tx - cam.x) * l; cam.y += (ty - cam.y) * l
      view.setAttribute("transform", `translate(${cam.x.toFixed(2)} ${cam.y.toFixed(2)}) scale(${cam.s.toFixed(4)})`)
    }
    for (const n of nodes.values()) {
      const visible = n.r > 0.3
      n.rimC.setAttribute("cx", String(n.x)); n.rimC.setAttribute("cy", String(n.y)); n.rimC.setAttribute("r", String(visible ? n.r + o.pad : 0))
      n.memC.setAttribute("cx", String(n.x)); n.memC.setAttribute("cy", String(n.y)); n.memC.setAttribute("r", String(visible ? Math.max(0, n.r + o.pad - o.rimW) : 0))
      if (!visible) { n.shape.setAttribute("d", ""); n.text.style.opacity = "0"; continue }
      const { pts, rm } = shapeOf(n, live)
      const d = pathOf(pts)
      n.shape.setAttribute("d", d); n.clipPath.setAttribute("d", d)
      let cx = 0, cy = 0, minY = Infinity, maxY = -Infinity, minX = Infinity, maxX = -Infinity
      for (const [x, y] of pts) { cx += x; cy += y; minY = Math.min(minY, y); maxY = Math.max(maxY, y); minX = Math.min(minX, x); maxX = Math.max(maxX, x) }
      cx /= pts.length; cy /= pts.length
      const h = n.fill * (maxY - minY)
      n.level.setAttribute("x", String(minX - 1)); n.level.setAttribute("width", String(maxX - minX + 2))
      n.level.setAttribute("y", String(maxY - h)); n.level.setAttribute("height", String(Math.max(0, h + 1)))
      // Label: fit the longer line inside ~1.75 × the cell's mean radius; hide it when it would be unreadable.
      // A long name shrinks to 10.5 and is then cut with an ellipsis rather than hiding the whole label.
      const sub = n.data.sub ?? ""
      let fs = Math.min(o.fontMax, Math.max(10.5, rm * 0.25))
      const longest = Math.max(Math.min(n.data.name.length, (rm * 1.75) / (10.5 * 0.55)), sub.length * 0.9)
      if (longest * fs * 0.55 > rm * 1.75) fs = (rm * 1.75) / (longest * 0.55)
      const fit = Math.floor((rm * 1.75) / (fs * 0.55))
      const name = n.data.name.length > fit ? `${n.data.name.slice(0, Math.max(1, fit - 1)).trimEnd()}…` : n.data.name
      const show = fs * cam.s >= 8 && rm > 13 && fit >= Math.min(n.data.name.length, 7)
      // Lift the label above a fill level, but only so far that it stays where the cell is wide enough; a nearly full cell
      // keeps it on the fill.
      cy -= Math.min(h * 0.5, rm * 0.3, Math.max(0, cy + fs * 1.5 - (maxY - h)))
      n.t1.textContent = name; n.t2.textContent = sub
      n.t1.setAttribute("x", String(cx)); n.t1.setAttribute("y", String(cy - fs * 0.12)); n.t1.setAttribute("font-size", String(fs))
      n.t2.setAttribute("x", String(cx)); n.t2.setAttribute("y", String(cy + fs * 1.1)); n.t2.setAttribute("font-size", String(fs * 0.88))
      n.text.style.opacity = show ? "1" : "0"
    }
    return moved
  }

  function isCalm(energy: number) { return energy < 0.03 * nodes.size + 0.05 }
  function wake() { calm = 0; if (!raf) raf = requestAnimationFrame(loop) }
  function loop() {
    const energy = step() + render()
    calm = isCalm(energy) ? calm + 1 : 0
    raf = calm >= CALM_STEPS ? 0 : requestAnimationFrame(loop)
  }

  return {
    set,
    highlight(ids: string | string[] | null) {
      highlighted = new Set([ids ?? []].flat().filter(Boolean))
      for (const n of nodes.values()) paint(n)
    },
    destroy() { cancelAnimationFrame(raf); raf = 0; svg.replaceChildren() },
  }
}

// Each category colour as a cell: a light tint with dark ink, and a stronger tint for fill levels. Written out in full so
// Tailwind emits them.
const TONES: Record<string, { shape: string; ink: string; level: string }> = {
  neutral: { shape: "fill-neutral-200 dark:fill-neutral-400/30", ink: "fill-neutral-950 dark:fill-neutral-50", level: "fill-neutral-400/60 dark:fill-neutral-400/45" },
  zinc: { shape: "fill-zinc-200 dark:fill-zinc-400/30", ink: "fill-zinc-950 dark:fill-zinc-50", level: "fill-zinc-400/60 dark:fill-zinc-400/45" },
  stone: { shape: "fill-stone-200 dark:fill-stone-400/30", ink: "fill-stone-950 dark:fill-stone-50", level: "fill-stone-400/60 dark:fill-stone-400/45" },
  red: { shape: "fill-red-200 dark:fill-red-400/30", ink: "fill-red-950 dark:fill-red-50", level: "fill-red-400/60 dark:fill-red-400/45" },
  orange: { shape: "fill-orange-200 dark:fill-orange-400/30", ink: "fill-orange-950 dark:fill-orange-50", level: "fill-orange-400/60 dark:fill-orange-400/45" },
  amber: { shape: "fill-amber-200 dark:fill-amber-400/30", ink: "fill-amber-950 dark:fill-amber-50", level: "fill-amber-400/60 dark:fill-amber-400/45" },
  yellow: { shape: "fill-yellow-200 dark:fill-yellow-400/30", ink: "fill-yellow-950 dark:fill-yellow-50", level: "fill-yellow-400/60 dark:fill-yellow-400/45" },
  lime: { shape: "fill-lime-200 dark:fill-lime-400/30", ink: "fill-lime-950 dark:fill-lime-50", level: "fill-lime-400/60 dark:fill-lime-400/45" },
  green: { shape: "fill-green-200 dark:fill-green-400/30", ink: "fill-green-950 dark:fill-green-50", level: "fill-green-400/60 dark:fill-green-400/45" },
  emerald: { shape: "fill-emerald-200 dark:fill-emerald-400/30", ink: "fill-emerald-950 dark:fill-emerald-50", level: "fill-emerald-400/60 dark:fill-emerald-400/45" },
  teal: { shape: "fill-teal-200 dark:fill-teal-400/30", ink: "fill-teal-950 dark:fill-teal-50", level: "fill-teal-400/60 dark:fill-teal-400/45" },
  cyan: { shape: "fill-cyan-200 dark:fill-cyan-400/30", ink: "fill-cyan-950 dark:fill-cyan-50", level: "fill-cyan-400/60 dark:fill-cyan-400/45" },
  sky: { shape: "fill-sky-200 dark:fill-sky-400/30", ink: "fill-sky-950 dark:fill-sky-50", level: "fill-sky-400/60 dark:fill-sky-400/45" },
  blue: { shape: "fill-blue-200 dark:fill-blue-400/30", ink: "fill-blue-950 dark:fill-blue-50", level: "fill-blue-400/60 dark:fill-blue-400/45" },
  indigo: { shape: "fill-indigo-200 dark:fill-indigo-400/30", ink: "fill-indigo-950 dark:fill-indigo-50", level: "fill-indigo-400/60 dark:fill-indigo-400/45" },
  violet: { shape: "fill-violet-200 dark:fill-violet-400/30", ink: "fill-violet-950 dark:fill-violet-50", level: "fill-violet-400/60 dark:fill-violet-400/45" },
  fuchsia: { shape: "fill-fuchsia-200 dark:fill-fuchsia-400/30", ink: "fill-fuchsia-950 dark:fill-fuchsia-50", level: "fill-fuchsia-400/60 dark:fill-fuchsia-400/45" },
  pink: { shape: "fill-pink-200 dark:fill-pink-400/30", ink: "fill-pink-950 dark:fill-pink-50", level: "fill-pink-400/60 dark:fill-pink-400/45" },
  rose: { shape: "fill-rose-200 dark:fill-rose-400/30", ink: "fill-rose-950 dark:fill-rose-50", level: "fill-rose-400/60 dark:fill-rose-400/45" },
}

export const cellTone = (color: string | null | undefined) => TONES[color ?? "neutral"] ?? TONES.neutral!
