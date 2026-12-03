"""Turns text into SVG outlines from the self-hosted variable fonts, at fixed axis values.

The logos must not depend on a web font, so every letter becomes a path. Spacing starts from the font's own
GPOS kerning (read after the font is fixed at the chosen axes) and then takes hand adjustments.
"""
import functools
from pathlib import Path

from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

FONTS = str(Path(__file__).resolve().parents[2] / 'runner' / 'web' / 'fonts') + '/'


@functools.lru_cache(None)
def instance(file, axes):
    font = TTFont(FONTS + file)
    if 'fvar' in font:
        font = instancer.instantiateVariableFont(font, dict(axes))
    return font


def _pair_kerning(font):
    """Returns {(left glyph, right glyph): x advance change} from the GPOS kern feature (pair adjustments only)."""
    pairs = {}
    if 'GPOS' not in font:
        return pairs
    gpos = font['GPOS'].table
    lookups = set()
    for record in gpos.FeatureList.FeatureRecord:
        if record.FeatureTag == 'kern':
            lookups.update(record.Feature.LookupListIndex)
    glyphs = font.getGlyphOrder()
    for index in sorted(lookups):
        lookup = gpos.LookupList.Lookup[index]
        for sub in lookup.SubTable:
            if lookup.LookupType == 9:
                sub = sub.ExtSubTable
            if getattr(sub, 'Format', None) is None or not hasattr(sub, 'Coverage'):
                continue
            if sub.Format == 1:
                for first, pairset in zip(sub.Coverage.glyphs, sub.PairSet):
                    for value in pairset.PairValueRecord:
                        advance = getattr(value.Value1, 'XAdvance', 0) if value.Value1 else 0
                        pairs.setdefault((first, value.SecondGlyph), advance)
            elif sub.Format == 2:
                class1 = sub.ClassDef1.classDefs
                class2 = sub.ClassDef2.classDefs
                for first in sub.Coverage.glyphs:
                    row = sub.Class1Record[class1.get(first, 0)]
                    for second in glyphs:
                        record = row.Class2Record[class2.get(second, 0)]
                        advance = getattr(record.Value1, 'XAdvance', 0) if record.Value1 else 0
                        if advance:
                            pairs.setdefault((first, second), advance)
    return pairs


@functools.lru_cache(None)
def kerning(file, axes):
    return _pair_kerning(instance(file, axes))


def run(file, axes, text, size, track=0, adjust=None):
    """Lays out one line of text with its baseline at y = 0.

    track: extra space after every letter, in thousandths of the size.
    adjust: {index of the letter: extra space before it, in thousandths of the size}.
    Returns (letters, width, (x0, y0, x1, y1) ink bounds), each letter {ch, d, x, adv, box}.
    """
    key = tuple(sorted(axes.items()))
    font = instance(file, key)
    pairs = kerning(file, key)
    scale = size / font['head'].unitsPerEm
    cmap = font.getBestCmap()
    glyph_set = font.getGlyphSet()
    metrics = font['hmtx']
    adjust = adjust or {}
    x = 0.0
    letters = []
    previous = None
    for index, ch in enumerate(text):
        name = cmap[ord(ch)]
        if previous is not None:
            x += pairs.get((previous, name), 0) * scale
        x += adjust.get(index, 0) * size / 1000
        pen = SVGPathPen(glyph_set, ntos=lambda value: f'{value:.2f}'.rstrip('0').rstrip('.'))
        glyph_set[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x, 0)))
        bounds = BoundsPen(glyph_set)
        glyph_set[name].draw(TransformPen(bounds, (scale, 0, 0, -scale, x, 0)))
        advance = metrics[name][0] * scale
        letters.append({'ch': ch, 'd': pen.getCommands(), 'x': x, 'adv': advance, 'box': bounds.bounds})
        x += advance + track * size / 1000
        previous = name
    boxes = [letter['box'] for letter in letters if letter['box']]
    ink = (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))
    return letters, x - track * size / 1000, ink


def path(letters):
    return ''.join(letter['d'] for letter in letters)
