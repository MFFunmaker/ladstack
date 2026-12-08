"""Builds the LAD Stack logo files (the Echo design) as SVG, with every letter as an outline.

Run from any folder: python3 brand/source/logo.py. It needs fontTools and brotli (pip install fonttools brotli),
and it reads the Fraunces font files in runner/web/fonts. It writes the SVG files into brand/.

The design: the word "lad" in Fraunces italic, repeated three times behind itself, each copy one step lower and
to the right, so the copies make a stack. A thin line in the background colour separates each copy from the next.
"""
from pathlib import Path

import glyphs as g

OUT = Path(__file__).resolve().parents[1]

CHALK, DAWN, SNEEZE, TOBIKO, KYURI, FOREST = '#F6F4F1', '#ECE2CE', '#F2B635', '#E45C10', '#4B5D16', '#223300'
HEAVY = ('fraunces-italic.woff2', dict(opsz=144, wght=900, SOFT=100, WONK=1))
LIGHT = ('fraunces-italic.woff2', dict(opsz=144, wght=420, SOFT=100, WONK=1))

SIZE, STEP, LINE = 330, 11, 5
LAD_SPACING = {1: -14, 2: -10}
STACK_SIZE, STACK_SPACING = 132, {1: -8}

# Colours for each background: the copies from the back to the front, the front word, the word "stack",
# and the separating line (always the background colour).
THEMES = {
    'dark': dict(copies=[KYURI, TOBIKO, SNEEZE], front=DAWN, stack=SNEEZE, line=FOREST, ground=FOREST),
    'light': dict(copies=[KYURI, TOBIKO, SNEEZE], front=FOREST, stack=TOBIKO, line=CHALK, ground=CHALK),
}


def write(name, box, body, ground=None, pad=0, radius=0):
    x0, y0, x1, y1 = box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad
    width, height = x1 - x0, y1 - y0
    rect = f'<rect x="{x0:.2f}" y="{y0:.2f}" width="{width:.2f}" height="{height:.2f}" rx="{radius}" fill="{ground}"/>' if ground else ''
    (OUT / f'{name}.svg').write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width:.0f}" height="{height:.0f}" '
        f'viewBox="{x0:.2f} {y0:.2f} {width:.2f} {height:.2f}"><title>LAD Stack</title>{rect}{body}</svg>\n')


def echo(text, size, step, line, theme, spacing=None):
    """The word and its copies, with the front word's ink starting at x = 0 and its baseline at y = 0."""
    letters, _, ink = g.run(*HEAVY, text, size, 0, spacing)
    d = g.path(letters)
    stroke = f'stroke="{theme["line"]}" stroke-width="{line}" stroke-linejoin="round" paint-order="stroke"'
    layers = []
    count = len(theme['copies'])
    for index, colour in enumerate(theme['copies'] + [theme['front']]):
        offset = step * (count - index)
        layers.append(f'<path transform="translate({offset - ink[0]:.2f} {offset:.2f})" d="{d}" fill="{colour}" {stroke}/>')
    half = line / 2
    box = (-half, ink[1] - half, ink[2] - ink[0] + step * count + half, ink[3] + step * count + half)
    return ''.join(layers), box


def lockup(theme):
    """"lad" with its copies, and "stack" set under its right end."""
    body, box = echo('lad', SIZE, STEP, LINE, theme, LAD_SPACING)
    letters, _, ink = g.run(*LIGHT, 'stack', STACK_SIZE, 0, STACK_SPACING)
    right = box[2] - 6
    baseline = 150
    left = right - ink[2]
    body += f'<path transform="translate({left:.2f} {baseline})" d="{g.path(letters)}" fill="{theme["stack"]}"/>'
    whole = (min(box[0], left + ink[0]), min(box[1], baseline + ink[1]), max(box[2], right), max(box[3], baseline + ink[3]))
    return body, whole


def icon():
    """A capital L with its copies on a rounded square, 256 by 256."""
    body, box = echo('L', 196, 7, 4, THEMES['dark'])
    width, height = box[2] - box[0], box[3] - box[1]
    x, y = (256 - width) / 2 - box[0] - 4, (256 - height) / 2 - box[1] + 2
    (OUT / 'lad-stack-icon.svg').write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><title>LAD Stack</title>'
        f'<rect width="256" height="256" rx="56" fill="{FOREST}"/><g transform="translate({x:.2f} {y:.2f})">{body}</g></svg>\n')


for name, theme in THEMES.items():
    body, box = lockup(theme)
    write(f'lad-stack-logo-{name}', box, body, theme['ground'], pad=90, radius=0)
    write(f'lad-stack-wordmark-on-{name}', box, body)
    mark, mark_box = echo('lad', SIZE, STEP, LINE, theme, LAD_SPACING)
    write(f'lad-stack-mark-on-{name}', mark_box, mark)
icon()
