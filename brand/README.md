# LAD Stack logo

The logo is called Echo. It shows the word "lad" in heavy italic, with three copies behind it. Each copy sits one step lower and to the right, so the copies make a stack.

Every letter in these files is an outline. The files do not need a font.

## Files

| File | Use |
| --- | --- |
| `lad-stack-logo-dark.svg`, `.png` | Full logo ("lad" and "stack") on a Blind Forest background |
| `lad-stack-logo-light.svg`, `.png` | Full logo on a White Chalk background |
| `lad-stack-wordmark-on-dark.svg` | Full logo with no background, to place on Blind Forest (#223300) |
| `lad-stack-wordmark-on-light.svg` | Full logo with no background, to place on White Chalk (#F6F4F1) |
| `lad-stack-mark-on-dark.svg`, `lad-stack-mark-on-light.svg` | "lad" with its copies only, with no background |
| `lad-stack-icon.svg` | Capital L with its copies, on a rounded square |
| `lad-stack-icon-512.png`, `-192.png`, `-180.png`, `-32.png`, `favicon.ico` (16, 32, 48 px) | Icon sizes for app tiles, Apple touch icons, and browser tabs |

The PNG files of the full logo are twice the size of their SVG files.

A thin line in the background colour separates each copy from the next. For this reason, a file with no background must go on its matching background colour. On a different colour, the separating lines show as outlines.

## Colours

| Name | Hex | Dark version | Light version |
| --- | --- | --- | --- |
| Blind Forest | #223300 | background, separating lines | front word |
| Radiant Dawn | #ECE2CE | front word | |
| White Chalk | #F6F4F1 | | background, separating lines |
| Sneezeweeds | #F2B635 | first copy, "stack" | first copy |
| Tobiko Orange | #E45C10 | second copy | second copy, "stack" |
| Kyuri Green | #4B5D16 | third copy | third copy |

## Letters

- "lad" and "L": Fraunces Italic, optical size 144, weight 900, Soft 100, Wonky 1.
- "stack": Fraunces Italic, optical size 144, weight 420, Soft 100, Wonky 1.

Fraunces is under the SIL Open Font License (`runner/web/fonts/LICENSE-fraunces.txt`). The license permits artwork made from the font's outlines.

## Build the files again

```sh
pip install fonttools brotli
python3 brand/source/logo.py
```

The script reads the font files in `runner/web/fonts` and writes the SVG files into `brand/`. It does not make the PNG files; those were rendered in Chromium from the SVG files at twice their size, and the smaller icon sizes were scaled from the 512 px icon.
