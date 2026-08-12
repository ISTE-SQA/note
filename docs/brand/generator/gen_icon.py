"""
Parametric generator for the productivity-platform icon.

Everything is derived mathematically on Lucide's 24x24 grid:
  - 2px centered stroke, round caps, round joins
  - >= 1px padding inside the canvas
  - >= ~2px spacing between distinct elements

Composition:
  - rounded hexagon container (open path, gap cut for the AI spark)
  - speech bubble merged with note lines (chat + notes)
  - 4-point spark at the top-right (AI)
"""
import math

# ----------------------------------------------------------------------------
# tiny 2D helpers
# ----------------------------------------------------------------------------
def sub(a, b): return (a[0] - b[0], a[1] - b[1])
def add(a, b): return (a[0] + b[0], a[1] + b[1])
def mul(a, k): return (a[0] * k, a[1] * k)
def norm(a):
    l = math.hypot(*a)
    return (a[0] / l, a[1] / l)
def dist(a, b): return math.hypot(a[0] - b[0], a[1] - b[1])
def cross(a, b): return a[0] * b[1] - a[1] * b[0]
def f(v):
    """format a number for SVG: trim to 3 decimals, strip trailing zeros"""
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s
def P(p): return f"{f(p[0])} {f(p[1])}"


# ----------------------------------------------------------------------------
# rounded polygon -> list of primitives (lines + circular arcs)
# ----------------------------------------------------------------------------
class Line:
    kind = "line"
    def __init__(self, a, b):
        self.a, self.b = a, b
        self.length = dist(a, b)
    def at(self, s):
        t = s / self.length if self.length else 0
        return add(self.a, mul(sub(self.b, self.a), t))
    def cmd_to(self, s):          # partial: from self.a up to arclength s
        return f"L {P(self.at(s))}"
    def cmd_from(self, s):        # partial: from s to self.b  (assumes pen at at(s))
        return f"L {P(self.b)}"
    def cmd_full(self):
        return f"L {P(self.b)}"

class Arc:
    kind = "arc"
    def __init__(self, c, r, a0, a1, sweep):
        self.c, self.r, self.a0, self.a1, self.sweep = c, r, a0, a1, sweep
        self.da = a1 - a0
        self.length = abs(self.da) * r
        self.a = self.pt(a0)
        self.b = self.pt(a1)
    def pt(self, ang):
        return (self.c[0] + self.r * math.cos(ang), self.c[1] + self.r * math.sin(ang))
    def at(self, s):
        t = s / self.length if self.length else 0
        return self.pt(self.a0 + self.da * t)
    def _arc_cmd(self, p_end, da):
        large = 1 if abs(da) > math.pi else 0
        sweep = 1 if da > 0 else 0
        return f"A {f(self.r)} {f(self.r)} 0 {large} {sweep} {P(p_end)}"
    def cmd_to(self, s):
        t = s / self.length if self.length else 0
        da = self.da * t
        return self._arc_cmd(self.pt(self.a0 + da), da)
    def cmd_from(self, s):
        t = s / self.length if self.length else 0
        da = self.da * (1 - t)
        return self._arc_cmd(self.b, da)
    def cmd_full(self):
        return self._arc_cmd(self.b, self.da)


def rounded_polygon(pts, radii):
    """Return list of primitives tracing a closed rounded polygon.
    radii: list, one desired corner radius per vertex (clamped to fit)."""
    n = len(pts)
    corners = []
    for i in range(n):
        p_prev, p, p_next = pts[i - 1], pts[i], pts[(i + 1) % n]
        v1 = norm(sub(p_prev, p))     # unit vector along incoming edge, pointing away
        v2 = norm(sub(p_next, p))     # unit vector along outgoing edge
        ang = math.acos(max(-1, min(1, v1[0] * v2[0] + v1[1] * v2[1])))  # interior angle
        t_max = min(dist(p, p_prev), dist(p, p_next)) / 2
        r = radii[i]
        t = r / math.tan(ang / 2)
        if t > t_max:                                   # clamp
            t = t_max
            r = t * math.tan(ang / 2)
        p1 = add(p, mul(v1, t))                         # tangent point on incoming edge
        p2 = add(p, mul(v2, t))                         # tangent point on outgoing edge
        bis = norm(add(v1, v2))                         # bisector, pointing inward
        c = add(p, mul(bis, r / math.sin(ang / 2)))     # arc centre
        a0 = math.atan2(p1[1] - c[1], p1[0] - c[0])
        a1 = math.atan2(p2[1] - c[1], p2[0] - c[0])
        turn = cross(sub(p, p_prev), sub(p_next, p))    # +ve => clockwise in screen coords
        while a1 - a0 > math.pi:  a1 -= 2 * math.pi
        while a1 - a0 < -math.pi: a1 += 2 * math.pi
        if turn > 0 and a1 < a0: a1 += 2 * math.pi
        if turn < 0 and a1 > a0: a1 -= 2 * math.pi
        corners.append((p1, p2, Arc(c, r, a0, a1, 1 if turn > 0 else 0)))

    prims = []
    for i in range(n):
        _, p2_i, arc_i = corners[i]
        p1_j, _, _ = corners[(i + 1) % n]
        prims.append(arc_i)
        prims.append(Line(p2_i, p1_j))
    return prims


def prims_to_path(prims, closed=True):
    d = [f"M {P(prims[0].a)}"] + [p.cmd_full() for p in prims]
    if closed:
        d.append("Z")
    return " ".join(d)


def sample_prims(prims, step=0.02):
    out = []
    for pr in prims:
        n = max(2, int(pr.length / step))
        for i in range(n):
            out.append(pr.at(pr.length * i / n))
    return out


# ----------------------------------------------------------------------------
# 4-point spark
# ----------------------------------------------------------------------------
def spark_path(c, R, fullness=0.30, rot=0.0):
    """Four-point star: tips on the axes, concave quadratic sides.
    fullness=0 -> control point at the centre (thinnest); higher = fuller."""
    tips = [(c[0] + R * math.cos(rot + i * math.pi / 2),
             c[1] + R * math.sin(rot + i * math.pi / 2)) for i in range(4)]
    k = fullness * R
    d = [f"M {P(tips[0])}"]
    for i in range(4):
        mid_ang = rot + (i + 0.5) * math.pi / 2
        ctrl = (c[0] + k * math.cos(mid_ang), c[1] + k * math.sin(mid_ang))
        d.append(f"Q {P(ctrl)} {P(tips[(i + 1) % 4])}")
    d.append("Z")
    return " ".join(d), tips


def sample_spark(c, R, fullness=0.30, rot=0.0, n=160):
    tips = [(c[0] + R * math.cos(rot + i * math.pi / 2),
             c[1] + R * math.sin(rot + i * math.pi / 2)) for i in range(4)]
    k = fullness * R
    pts = []
    for i in range(4):
        p0, p2 = tips[i], tips[(i + 1) % 4]
        mid_ang = rot + (i + 0.5) * math.pi / 2
        p1 = (c[0] + k * math.cos(mid_ang), c[1] + k * math.sin(mid_ang))
        for j in range(n // 4):
            t = j / (n // 4)
            u = 1 - t
            pts.append((u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
                        u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]))
    return pts


# ----------------------------------------------------------------------------
# trim a closed primitive loop where it comes within `clear` of `obstacle`
# ----------------------------------------------------------------------------
def trim_loop(prims, obstacle_pts, clear):
    step = 0.01
    total = sum(p.length for p in prims)
    samples = []
    s = 0.0
    while s < total:
        # locate primitive
        acc = 0.0
        for pr in prims:
            if s <= acc + pr.length or pr is prims[-1]:
                pt = pr.at(min(s - acc, pr.length))
                break
            acc += pr.length
        dmin = min(math.hypot(pt[0] - o[0], pt[1] - o[1]) for o in obstacle_pts)
        samples.append((s, dmin < clear))
        s += step
    blocked = [s for s, b in samples if b]
    if not blocked:
        return prims_to_path(prims, closed=True), None
    # find contiguous blocked run allowing wraparound
    flags = [b for _, b in samples]
    n = len(flags)
    start = next(i for i in range(n) if flags[i] and not flags[i - 1])
    end = start
    while flags[(end + 1) % n]:
        end = (end + 1) % n
    s_gap_start = samples[start][0]     # first blocked arclength
    s_gap_end = samples[end][0]         # last blocked arclength
    # keep the complement: draw from s_gap_end -> around -> s_gap_start
    return _partial_path(prims, s_gap_end, s_gap_start, total), (s_gap_start, s_gap_end)


def _partial_path(prims, s_from, s_to, total):
    """Emit an open path walking from arclength s_from forward to s_to."""
    # build (prim, start_s) index
    idx, acc = [], 0.0
    for pr in prims:
        idx.append((pr, acc, acc + pr.length))
        acc += pr.length

    def locate(s):
        s = s % total
        for i, (pr, a, b) in enumerate(idx):
            if a <= s <= b:
                return i, s - a
        return len(idx) - 1, idx[-1][0].length

    i0, o0 = locate(s_from)
    i1, o1 = locate(s_to)
    start_pt = idx[i0][0].at(o0)
    d = [f"M {P(start_pt)}"]
    i = i0
    first = True
    while True:
        pr = idx[i][0]
        if i == i1 and not first:
            d.append(pr.cmd_to(o1))
            break
        if first:
            if i == i1 and (o1 > o0):
                # same primitive, short run
                if pr.kind == "line":
                    d.append(f"L {P(pr.at(o1))}")
                else:
                    da = pr.da * ((o1 - o0) / pr.length)
                    large = 1 if abs(da) > math.pi else 0
                    sweep = 1 if da > 0 else 0
                    d.append(f"A {f(pr.r)} {f(pr.r)} 0 {large} {sweep} {P(pr.at(o1))}")
                break
            if pr.kind == "line":
                d.append(f"L {P(pr.b)}")
            else:
                da = pr.da * (1 - o0 / pr.length)
                large = 1 if abs(da) > math.pi else 0
                sweep = 1 if da > 0 else 0
                d.append(f"A {f(pr.r)} {f(pr.r)} 0 {large} {sweep} {P(pr.b)}")
            first = False
        else:
            d.append(pr.cmd_full())
        i = (i + 1) % len(idx)
    return " ".join(d)
