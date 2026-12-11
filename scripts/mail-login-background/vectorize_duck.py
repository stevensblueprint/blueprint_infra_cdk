"""Traces duck-walk.webp (270 x 282) into flat-colour polygons, because Cognito's SVG validator
rejects <image>. Quantises the opaque pixels to K colours (the art is flat voxel faces plus a faint
speckle), cleans each colour mask, and emits one polygon per region, largest first so smaller
regions (eyes, speckle) paint on top. Output: duck.svgfrag (a <g> in the sprite's own pixel
units) and duck.svg (standalone, for checking; not committed). Needs opencv-python and numpy.

Usage: python3 scripts/mail-login-background/vectorize_duck.py [K] [epsilon]
"""
import os
import sys
import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
# The Blueprint Mail web app checkout (its mascots.css and duck art); a sibling of this repo by default
MAIL = os.environ.get("MAIL_WEB_DIR", os.path.join(HERE, "..", "..", "..", "blueprint_mail"))
K = int(sys.argv[1]) if len(sys.argv) > 1 else 14
EPS = float(sys.argv[2]) if len(sys.argv) > 2 else 0.8
SCALE = 4  # trace on a 4x upscale so polygon corners land between pixels

SRC = os.path.join(MAIL, "src", "assets", "brand", "duck-walk.webp")
img = cv2.imread(SRC, cv2.IMREAD_UNCHANGED)  # BGRA
if img is None:
    sys.exit(f"Can't read {SRC}; set MAIL_WEB_DIR to the blueprint_mail checkout")
h, w = img.shape[:2]
alpha = img[:, :, 3]
opaque = alpha > 127
px = img[:, :, :3][opaque].astype(np.float32)
crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 50, 0.5)
cv2.setRNGSeed(1)  # same polygons on every run
_, labels, centers = cv2.kmeans(px, K, None, crit, 6, cv2.KMEANS_PP_CENTERS)
lab = np.full((h, w), -1, np.int32)
lab[opaque] = labels.ravel()
# Majority filter to drop single stray pixels on the anti-aliased edges
big = cv2.resize(lab.astype(np.float32), (w * SCALE, h * SCALE), interpolation=cv2.INTER_NEAREST).astype(np.int32)

regions = []
for k in range(K):
    m = (big == k).astype(np.uint8) * 255
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    cs, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    b, g, r = centers[k]
    col = f"#{int(r):02x}{int(g):02x}{int(b):02x}"
    for c in cs:
        area = cv2.contourArea(c) / SCALE / SCALE
        if area < 3:
            continue
        ap = cv2.approxPolyDP(c, EPS * SCALE, True)
        pts = " ".join(f"{p[0][0] / SCALE:.2f},{p[0][1] / SCALE:.2f}".replace(".00", "") for p in ap)
        regions.append((area, col, pts))

# Silhouette underlay in the commonest colour of each area so seams between regions never show blue
sil = (cv2.resize(opaque.astype(np.uint8) * 255, (w * SCALE, h * SCALE), interpolation=cv2.INTER_NEAREST))
cs, _ = cv2.findContours(sil, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
regions.sort(key=lambda r: -r[0])
parts = []
for c in cs:
    ap = cv2.approxPolyDP(c, EPS * SCALE, True)
    pts = " ".join(f"{p[0][0] / SCALE:.2f},{p[0][1] / SCALE:.2f}".replace(".00", "") for p in ap)
    parts.append(f'<polygon fill="#c9c9cb" points="{pts}"/>')
for area, col, pts in regions:
    parts.append(f'<polygon fill="{col}" stroke="{col}" stroke-width="0.6" stroke-linejoin="round" points="{pts}"/>')
frag = "".join(parts)
open(os.path.join(HERE, "duck.svgfrag"), "w").write(frag)
open(os.path.join(HERE, "duck.svg"), "w").write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w*3}" height="{h*3}">{frag}</svg>')
print(len(regions), "regions,", len(frag), "bytes")
