"""Builds the animated page background for Mail's Cognito managed login (lib/constructs/mail-login/background.svg).

The island is a port of blueprint_mail/src/design/mascots/DuckScene.tsx (viewBox 440 x 200) and the
duck's 14 s walk/peck/hop loop is ported from mascots.css, with % transforms converted to user units
(SVG transforms resolve against the view box, not the element). The root <svg> has no width, height
or viewBox, so as a `background-size: cover` image it has no intrinsic size and simply fills the
page; the island is then placed with CSS calc() under the centred form at any width (mail_login_background).
Cognito's SVG validator rejects <image>, so the duck is a traced vector (duck.svgfrag, from vectorize_duck.py).
Motion stops under prefers-reduced-motion.

Usage: python3 scripts/mail-login-background/build.py [out.svg]
(MAIL_WEB_DIR overrides where the blueprint_mail checkout is.)
"""
import base64, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
# The Blueprint Mail web app checkout (its mascots.css and duck art); a sibling of this repo by default
MAIL = os.environ.get("MAIL_WEB_DIR", os.path.join(HERE, "..", "..", "..", "blueprint_mail"))
DX, DY = 0.6, 0.36
C = dict(grassTop="#cfe6ff", grass="#95c9ff", grassSide="#7db7f0", soil="#2f86da", soilSide="#2672c0",
         under1="#1f70c2", under1Side="#1a62ad", under2="#165ea9", under2Side="#12519a",
         white="#dbdbdc", whiteTop="#ededed", whiteSide="#c6c6c8", paper="#ffffff", ink="#3f4254",
         beak="#e7a885", beakTop="#efbb9d", beakSide="#d4926e")

def n(v):
    return f"{v:.3f}".rstrip("0").rstrip(".")

def box(x, y, w, h, d, front, top=None, side=None):
    dx, dy = d * DX, d * DY
    out = []
    if side:
        out.append(f'<polygon fill="{side}" points="{n(x+w)},{n(y)} {n(x+w+dx)},{n(y-dy)} {n(x+w+dx)},{n(y+h-dy)} {n(x+w)},{n(y+h)}"/>')
    if top:
        out.append(f'<polygon fill="{top}" points="{n(x)},{n(y)} {n(x+w)},{n(y)} {n(x+w+dx)},{n(y-dy)} {n(x+dx)},{n(y-dy)}"/>')
    out.append(f'<rect fill="{front}" x="{n(x)}" y="{n(y)}" width="{n(w)}" height="{n(h)}"/>')
    return "".join(out)

def speckle(x, y, w, h, count, seed):
    s = float(seed)
    def rnd():
        nonlocal s
        s = (s * 1103515245.0 + 12345.0) % 2147483648.0  # same double arithmetic as the JS original
        return s / 2147483648.0
    out = []
    for _ in range(count):
        sx = x + int(rnd() * (w / 4) // 1) * 4
        sy = y + int(rnd() * (h / 4) // 1) * 4
        light = rnd() < 0.5
        out.append(f'<rect x="{sx}" y="{sy}" width="4" height="4" fill="{"#fff" if light else "#000"}" fill-opacity="{0.07 if light else 0.06}"/>')
    return "".join(out)

def flower(x, top):
    g = 147
    return "".join([
        box(x - 2, top + 10, 4, g - top - 10, 3, C["grass"], side=C["grassSide"]),
        box(x + 2, top + 22, 7, 5, 3, C["grass"], C["grassTop"], C["grassSide"]),
        box(x - 5, top - 10, 10, 10, 5, C["white"], C["whiteTop"], C["whiteSide"]),
        box(x - 15, top, 10, 10, 5, C["white"], C["whiteTop"]),
        box(x + 5, top, 10, 10, 5, C["white"], C["whiteTop"], C["whiteSide"]),
        box(x - 5, top, 10, 10, 5, C["beak"], side=C["beakSide"]),
    ])

def ground():
    p = [
        box(116, 186, 200, 10, 10, C["under2"], side=C["under2Side"]),
        box(56, 174, 324, 12, 12, C["under1"], side=C["under1Side"]),
        speckle(60, 176, 316, 8, 10, 7),
        box(20, 150, 390, 24, 16, C["soil"], C["grassTop"], C["soilSide"]),
        box(20, 150, 390, 6, 16, C["grass"], side=C["grassSide"]),
    ]
    for i, x in enumerate([44, 96, 148, 212, 268, 332, 384]):
        p.append(f'<rect x="{x}" y="156" width="{8 if i % 2 else 4}" height="4" fill="{C["grass"]}"/>')
    p += [speckle(24, 160, 384, 12, 24, 3), speckle(36, 144, 368, 4, 9, 11),
          box(48, 100, 8, 46, 8, C["white"], side=C["whiteSide"]),
          box(28, 78, 40, 24, 22, C["white"], C["whiteTop"], C["whiteSide"]),
          speckle(28, 78, 40, 24, 5, 5),
          f'<rect x="33" y="83" width="30" height="9" fill="{C["ink"]}"/>',
          f'<rect x="38" y="88" width="20" height="13" fill="{C["paper"]}"/>',
          f'<polyline points="38,88 48,95 58,88" fill="none" stroke="{C["whiteSide"]}" stroke-width="1.5"/>',
          box(74, 62, 2, 30, 2, C["whiteTop"], side=C["whiteSide"]),
          box(76, 62, 12, 8, 3, C["beak"], C["beakTop"], C["beakSide"]),
          flower(372, 102), flower(398, 118)]
    return "".join(p)

# --- Duck geometry (mascots.css box model mapped into the 440 x 200 view box) --------------------
DUCK_W = 112.0
DUCK_H = DUCK_W * 282 / 270          # 116.98
DUCK_X = 92.0                        # left: 20.909%
DUCK_Y = 147.0 - DUCK_H              # bottom: 26.5% -> stands on y 147
ORIGIN_X = DUCK_X + 0.587 * DUCK_W   # 58.7% across the sprite
FACE_ORIGIN = f"{n(ORIGIN_X)}px {n(DUCK_Y + DUCK_H / 2)}px"
STEP_ORIGIN = f"{n(ORIGIN_X)}px 147px"
SH_CX, SH_CY = DUCK_X + 0.195 * DUCK_W + 0.39 * DUCK_W, 147.0 + 0.045 * DUCK_H - 0.045 * DUCK_H
SH_RX, SH_RY = 0.39 * DUCK_W, 0.045 * DUCK_H

def port_keyframes(css, name):
    """Copies one @keyframes block, turning translateX(%) of the walker's width and translateY(%)
    of the sprite's height into user units."""
    m = re.search(r"@keyframes " + name + r" \{(.*?)\n\}", css, re.S)
    body = m.group(1)
    body = re.sub(r"translateX\((-?[\d.]+)%\)", lambda k: f"translateX({n(float(k.group(1)) / 100 * DUCK_W)}px)", body)
    body = re.sub(r"translateY\((-?[\d.]+)%\)", lambda k: f"translateY({n(float(k.group(1)) / 100 * DUCK_H)}px)", body)
    body = re.sub(r"\s+", " ", body).strip()
    return f"@keyframes {name}{{{body}}}"

def build(grid=False, float_=False, still=False, island_pct=42, island_x=None):
    css_src = open(f"{MAIL}/src/design/mascots/mascots.css").read()
    still_x = n(0.68 * DUCK_W)
    kf = "".join(port_keyframes(css_src, k) for k in ("bp-duck-walk", "bp-duck-face", "bp-duck-step", "bp-duck-shadow"))
    float_css = ""
    if float_:
        float_css = ("#isle{animation:isle-float 4.8s cubic-bezier(0.37,0,0.63,1) infinite alternate}"
                     "@keyframes isle-float{from{transform:translateY(3px)}to{transform:translateY(-3px)}}")
    anim = "" if still else (
        "@media (prefers-reduced-motion: no-preference){"
        "#walker{animation:bp-duck-walk 14s linear infinite}"
        "#face{animation:bp-duck-face 14s linear infinite}"
        "#step{animation:bp-duck-step 14s linear infinite}"
        "#shadow{animation:bp-duck-shadow 14s linear infinite}"
        + float_css + "}" + kf)
    # Island placement: right of a START form (form box ends ~ 480px), centred in what is left.
    # island_x/width use CSS geometry properties, which Chromium/WebKit/Gecko all support on <svg>.
    # The <g> transform's % resolve against the root viewport (transform-box: view-box), i.e. the page.
    ix = island_x or f"calc(480px + (100% - 480px - {island_pct}%) / 2)"
    style = (
        f"#place{{transform:translateX({ix})}}"
        f"#walker{{transform:translateX({still_x}px)}}"
        f"#face{{transform-origin:{FACE_ORIGIN}}}"
        f"#step{{transform-origin:{STEP_ORIGIN}}}"
        f"#shadow{{transform-origin:{n(SH_CX)}px {n(SH_CY)}px}}"
        "@media (max-width: 860px){#place{display:none}}"
        + anim)
    grid_svg = ""
    if grid:
        grid_svg = (
            '<defs><pattern id="minor" width="24" height="24" patternUnits="userSpaceOnUse">'
            '<path d="M24 0H0V24" fill="none" stroke="#fff" stroke-opacity="0.07" stroke-width="1"/></pattern>'
            '<pattern id="major" width="120" height="120" patternUnits="userSpaceOnUse">'
            '<rect width="120" height="120" fill="url(#minor)"/>'
            '<path d="M120 0H0V120" fill="none" stroke="#fff" stroke-opacity="0.12" stroke-width="1"/></pattern>'
            '<radialGradient id="fade" cx="50%" cy="50%" r="75%"><stop offset="0" stop-color="#fff"/>'
            '<stop offset="1" stop-color="#fff" stop-opacity="0.35"/></radialGradient>'
            '<mask id="m"><rect width="100%" height="100%" fill="url(#fade)"/></mask></defs>'
            '<rect width="100%" height="100%" fill="url(#major)" mask="url(#m)"/>')
    shadow = (f'<defs><radialGradient id="sh"><stop offset="0" stop-color="#202329" stop-opacity="0.38"/>'
              f'<stop offset="1" stop-color="#202329" stop-opacity="0"/></radialGradient></defs>'
              f'<ellipse id="shadow" cx="{n(SH_CX)}" cy="{n(SH_CY)}" rx="{n(SH_RX)}" ry="{n(SH_RY)}" fill="url(#sh)"/>')
    # Cognito's SVG validator rejects <image>, so the duck is the traced vector (vectorize_duck.py)
    frag = open(os.path.join(HERE, "duck.svgfrag")).read()
    duck = (f'<g id="walker"><g id="face">{shadow}<g id="step">'
            f'<g transform="translate({n(DUCK_X)} {n(DUCK_Y)}) scale({n(DUCK_W / 270)})">{frag}</g></g></g></g>')
    return ('<svg xmlns="http://www.w3.org/2000/svg">'
            f'<style>{style}</style>'
            '<rect width="100%" height="100%" fill="#0068cc"/>' + grid_svg +
            f'<g id="place"><svg id="scene" width="{island_pct}%" height="100%" viewBox="0 12 440 200" '
            'preserveAspectRatio="xMidYMid meet" overflow="visible">'
            f'<g id="isle">{ground()}{duck}</g></svg></g></svg>')

def mail_login_background():
    """Mail's sign-in page: the form centred on the grid, the island under it, centred and 26% of the
    page wide. The scene's own centre sits at 50% of the page height, so it drops by half the form card
    (~215px), a gap, and half its own height (5.9vw). Hidden on short or narrow windows (and phones)."""
    svg = build(grid=True, float_=True, island_pct=26, island_x="37%")
    old = "#place{transform:translateX(37%)}"
    assert old in svg
    return svg.replace(old, "#place{transform:translate(37%, calc(240px + 5.9vw))}"
                            "@media (max-height: 720px){#place{display:none}}")

if __name__ == "__main__":
    # Writes lib/constructs/mail-login/background.svg (or the path given)
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "..", "lib", "constructs", "mail-login", "background.svg")
    open(out, "w").write(mail_login_background())
    print(out, os.path.getsize(out), "bytes")
