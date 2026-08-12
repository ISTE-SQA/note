"""Regular hexagon + three text lines + AI star at the end of the last line."""
import math, json, random
import numpy as np
from gen_icon import *

CX, CY = 12.0, 12.0
R_HEX  = 10.2          # circumradius == side length  -> strictly regular
HEX_R  = 3.4           # corner radius (Lucide default ~2, so noticeably rounder)

# regular pointy-top hexagon: vertices every 60 deg starting at the top
hex_pts = [(CX + R_HEX * math.cos(math.radians(-90 + 60 * i)),
            CY + R_HEX * math.sin(math.radians(-90 + 60 * i))) for i in range(6)]
HEX_PRIMS = rounded_polygon(hex_pts, [HEX_R] * 6)
HEX_SAMP = np.array(sample_prims(HEX_PRIMS, 0.05))

PAD_STROKE, PAD_FILL, MINSEP = 2.02, 1.02, 2.00


def build(p):
    ys = [p["y0"], p["y0"] + p["g"], p["y0"] + 2 * p["g"]]
    x1 = [p["l1"], p["l2"], p["l3"]]
    lines = [np.array([(p["x0"] + (x1[k] - p["x0"]) * i / 40, ys[k]) for i in range(41)])
             for k in range(3)]
    star_c = (p["sx"], ys[2])
    star = np.array(sample_spark(star_c, p["sr"], p["sf"], n=128))
    return dict(ys=ys, x1=x1, lines=lines, star=star, star_c=star_c)


def md(A, B):
    return float(np.sqrt(((A[:, None, :] - B[None, :, :]) ** 2).sum(-1)).min())


def evaluate(p):
    g = build(p)
    L, S = g["lines"], g["star"]
    c = []
    for k in range(3):
        c.append((f"hex/line{k+1}", md(HEX_SAMP, L[k]) - MINSEP))
        c.append((f"star/line{k+1}", md(S, L[k]) - MINSEP))
    c.append(("line gap", p["g"] - 2.6))
    c.append(("taper 1>2", (p["l1"] - p["l2"]) - 1.6))
    c.append(("taper 2>3", (p["l2"] - p["l3"]) - 1.6))
    c.append(("line3 len", (p["l3"] - p["x0"]) - 3.2))
    c.append(("line1 len", (p["l1"] - p["x0"]) - 8.6))
    c.append(("star size", p["sr"] - 2.35))
    c.append(("hex/star", md(HEX_SAMP, S) - MINSEP))

    stroked = np.vstack(L)
    c.append(("pad lines", float(min(stroked.min() - PAD_STROKE,
                                     (24 - PAD_STROKE) - stroked.max()))))
    c.append(("pad star", float(min(S.min() - PAD_FILL, (24 - PAD_FILL) - S.max()))))
    # keep the whole group optically centred in the hexagon
    grp = np.vstack([stroked, S])
    c.append(("centre x", 0.45 - abs((grp[:, 0].min() + grp[:, 0].max()) / 2 - CX)))
    c.append(("centre y", 0.30 - abs((g["ys"][0] + g["ys"][2]) / 2 - CY)))

    slack = min(v for _, v in c)
    drift = sum((p[k] - BASE[k]) ** 2 / LEASH[k] ** 2 for k in LEASH)
    return min(slack, 1.0) - 0.30 * drift, slack, c, g


BASE  = dict(x0=6.8, l1=16.4, l2=13.4, l3=10.6, y0=8.4, g=3.6,
             sx=15.0, sr=2.45, sf=0.28)
STEP  = dict(x0=.14, l1=.16, l2=.16, l3=.16, y0=.12, g=.10, sx=.14, sr=.08)
LEASH = dict(x0=.8, l1=.9, l2=.9, l3=.9, y0=.6, g=.5, sx=.8, sr=.35)

if __name__ == "__main__":
    random.seed(3)
    best = dict(BASE); best_s = evaluate(best)[0]; cur = dict(best); temp = 1.0
    for _ in range(3000):
        cand = dict(cur)
        for k in random.sample(list(STEP), random.randint(1, 3)):
            cand[k] += random.gauss(0, STEP[k] * temp)
        s = evaluate(cand)[0]
        if s > best_s:
            best_s, best, cur = s, dict(cand), dict(cand)
        elif random.random() < 0.07 * temp:
            cur = cand
        temp = max(0.10, temp * 0.999)

    score, slack, cons, g = evaluate(best)
    print(f"score {score:+.3f}   min slack {slack:+.3f}\n")
    for n, v in cons:
        print(f"  {'OK ' if v >= 0 else '!! '}{n:<12}{v:+.3f}")
    print("\n  " + "  ".join(f"{k}={best[k]:.2f}" for k in sorted(best)))
    # confirm regularity
    sides = [dist(hex_pts[i], hex_pts[(i + 1) % 6]) for i in range(6)]
    print(f"\n  hexagon sides: {['%.4f' % s for s in sides]}")
    json.dump(best, open("params2.json", "w"), indent=1)
