import json, os
from gen_icon import *
import design2 as D

P = json.load(open("params2.json"))
g = D.build(P)

hex_d = prims_to_path(D.HEX_PRIMS, closed=True)
lines_d = [f"M {f(P['x0'])} {f(g['ys'][k])} H {f(g['x1'][k])}" for k in range(3)]
star_d, _ = spark_path(g["star_c"], P["sr"], P["sf"])

OUT = "/home/claude/out2"
os.makedirs(OUT, exist_ok=True)

GRAD = '''  <defs>
    <linearGradient id="{p}-a" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#FFD24D"/>
      <stop offset=".55" stop-color="#F7B01E"/>
      <stop offset="1" stop-color="#E07C0A"/>
    </linearGradient>
    <linearGradient id="{p}-b" x1="12.8" y1="13" x2="17.7" y2="18" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#FFE694"/>
      <stop offset="1" stop-color="#FBBF24"/>
    </linearGradient>
  </defs>'''


def svg(name, selected, nlines=3, cls="pf-icon"):
    stroke = f"url(#{name}-a)" if selected else "currentColor"
    fillc = f"url(#{name}-b)" if selected else "currentColor"
    s = ['<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"',
         f' fill="none" stroke="{stroke}" stroke-width="2" stroke-linecap="round"'
         f' stroke-linejoin="round" class="{cls}">']
    s = ["".join(s)]
    if selected:
        s.append(GRAD.format(p=name))
    s.append(f'  <path d="{hex_d}"/>')
    for k in range(nlines):
        s.append(f'  <path d="{lines_d[k]}"/>')
    s.append(f'  <path d="{star_d}" fill="{fillc}" stroke="none"/>')
    s.append("</svg>")
    return "\n".join(s) + "\n"


BADGE = f'''<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"
 fill="none" class="pf-icon pf-icon--badge">
  <defs>
    <linearGradient id="pfb-a" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#FFD24D"/>
      <stop offset=".55" stop-color="#F7B01E"/>
      <stop offset="1" stop-color="#E07C0A"/>
    </linearGradient>
  </defs>
  <path d="{hex_d}" fill="url(#pfb-a)"/>
  <g stroke="#1B1408" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
    <path d="{lines_d[0]}"/>
    <path d="{lines_d[1]}"/>
    <path d="{lines_d[2]}"/>
  </g>
  <path d="{star_d}" fill="#FFF6DC" stroke="#1B1408" stroke-width="1.1" stroke-linejoin="round"/>
</svg>
'''

files = {
    "icon.svg":          svg("pf", False),
    "icon-selected.svg": svg("pfs", True, cls="pf-icon pf-icon--selected"),
    "icon-badge.svg":    BADGE,
}
for k, v in files.items():
    open(f"{OUT}/{k}", "w").write(v)
json.dump({"hexagon": hex_d, "lines": lines_d, "star": star_d},
          open(f"{OUT}/paths.json", "w"), indent=1)

if __name__ == "__main__":
    import cairosvg
    from PIL import Image
    rows = []
    for fn, bg, fg in [("icon.svg", "#ffffff", "#3A3F4B"), ("icon.svg", "#15171c", "#9AA1AF"),
                       ("icon-selected.svg", "#ffffff", "#3A3F4B"),
                       ("icon-selected.svg", "#15171c", "#9AA1AF"),
                       ("icon-badge.svg", "#ffffff", "#3A3F4B")]:
        src = files[fn].replace("currentColor", fg)
        tiles = []
        for s in [200, 72, 48, 32, 24, 20, 16]:
            p = f"/tmp/w{fn}{s}{bg[1:]}.png"
            cairosvg.svg2png(bytestring=src.encode(), write_to=p, output_width=s,
                             output_height=s, background_color=bg)
            im = Image.open(p).convert("RGB")
            if s < 200:
                im = im.resize((200, 200), Image.NEAREST)
            tiles.append(im)
        row = Image.new("RGB", (len(tiles) * 208 + 8, 208), "#ffffff")
        for i, im in enumerate(tiles):
            row.paste(im, (8 + i * 208, 4))
        rows.append(row)
    sheet = Image.new("RGB", (rows[0].width, 208 * len(rows)), "#ffffff")
    for i, r in enumerate(rows):
        sheet.paste(r, (0, i * 208))
    sheet.save("/home/claude/sheet2.png")
    print("ok")
