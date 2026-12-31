# Gitgo Math Outlines

Gitgo Math Outlines. Derived from Latin Modern Math 1.959. Copyright 2012-2014 B. Jackowski, P. Strzelczyk and P. Pianowski on behalf of TeX Users Groups. Modified for Gitgo. Source: https://ctan.org/pkg/lm-math

The upstream authors maintain Latin Modern Math. The Gitgo project maintains this modified subset.
It contains 383 numeric outlines and advance/bound measurements from the original OpenType file.
It is used only for local display. No TeX executable, external font, system font loader, or remote
resource is used at runtime.

The input file was latinmodern-math.otf from TeX Live 2024, SHA-256
6075562b771f8b82f0c179e363389684f2dd09de30038269e2628e504bd7be0f.
The source package is available from [CTAN](https://ctan.org/pkg/lm-math).

## Manifest

- outlines.json contains one entry per Unicode character or named size variant.
  The tuple gives advance, left, bottom, right, top and numeric SVG path data.
  Metrics are in 1000 units per em. The SVG path baseline is 1750, with positive Y down.
  Conversion used fontloader for metrics and XeTeX at 1000 bp with dvisvgm 3.2.2
  --no-fonts=1 --precision=1 --no-styles for unhinted paths.
- GUST-FONT-LICENSE.txt contains the upstream GUST Font License.
- README.md records the origin, changes and file list.

The builder embeds the attribution and license together with the numeric data.
