# IEX DAM Buy/Sell curve digitizer (WebPlotDigitizer engine, offline)

This tool digitizes every `BuySellCurve<YYYYMMDD>_<HHMM>-<HHMM>` image that
`iex_dam_plots.py` downloads. It runs the open-source engine of WebPlotDigitizer
(automeris.io) in Node.js, so it needs no browser and no internet connection.

You don't need to calibrate anything by hand. On each IEX chart the X axis (MW)
changes from block to block, so the script does this for every image:

* It finds the gridlines to sub-pixel accuracy. The price axis is 0–10,000 INR/MWh with 11 gridlines.
* It reads the rotated MW tick labels with a small built-in digit reader (`ocr_templates.json`).
  It then checks that the labels follow the pattern step × 1, step × 2, and so on.
  A misread digit is ignored. If the labels can't be read, the image is skipped and you get a
  clear message, so a wrong scale is never used.
* It finds the black dashed **Clear** marker, which is IEX's own MCP/MCV point.
  It reports where that marker is and how far the digitized crossing is from it.
  This independently checks the whole chain.

## 1. One-time setup (needs internet once)

You need Node.js 18 or newer and Git.

```
Windows:      setup_windows.bat
Linux/macOS:  ./setup_offline.sh
```

This downloads WebPlotDigitizer next to the script and installs two small image libraries.
After that, everything runs offline. You can also copy the folder to another machine.

Quick test:

```
node iex_wpd_batch.js --input samples --out digitized_test
```

## 2. Download, then digitize

```
python iex_dam_plots.py --start 01-01-2026 --end 30-01-2026 --out iex_dam_plots
node iex_wpd_batch.js --input iex_dam_plots --out iex_digitized
```

The script searches the date subfolders. It takes about 0.25 s per image, so one month
(about 2,900 plots) takes roughly 12 minutes.

## Outputs (in `--out`)

| file | content |
|---|---|
| `summary.csv` | One row per plot: date, block, tick labels read, MW per tick, **MCP/MCV at the Clear marker**, MCP/MCV where the digitized curves cross, `crossing_vs_marker_px`, points kept and rejected for each filter, and warnings or errors |
| `all_points.csv` | Every digitized point: `date, block, series, Volume_MW, Price_INR_per_MWh` |
| `all_grid.csv` | Both curves as step functions on a 25 INR price grid: `date, block, price, Buy_MW, Sell_MW` |
| `<date>/<image>_Buy.csv`, `_Sell.csv` | Points for each image |
| `<date>/<image>_overlay.png`, `.tar` | Written only for images with a warning. The overlay shows kept points (green/black +), rejected points (magenta x) and the marker (orange). Open the `.tar` in WebPlotDigitizer (File > Load Project) to fix points by hand |

Run `node iex_wpd_batch.js --inspect <image>` to see what the automatic calibration finds
in a single image.

## How invalid points are avoided

1. Grey and black pixels are ignored: gridlines, axes, the dashed Clear lines and the ✕ markers, and the background.
2. A pixel counts as Buy only if blue clearly dominates it, and as Sell only if red does (`dominantMargin`).
   This keeps the faint anti-aliased edges of the 1-px lines and drops blended pixels where the curves cross.
3. Only pixels inside the plot box and within 0–10,000 INR and ≥ 0 MW are used. That removes the tick labels, the legend and the footer.
4. Small specks are removed.
5. WebPlotDigitizer's Averaging Window runs column by column **and** row by row. Vertical bid steps are kept, not collapsed to one point.
6. A point is rejected if it isn't on a curve pixel or has no neighbour nearby.
7. **Monotonicity**: Sell volume can't fall as price rises, and Buy volume can't rise. Points that break this are removed.
8. The image gets a warning if more than 15% of its points are rejected, or if the digitized crossing is more than 4 px from the Clear marker.

## Accuracy

On the 11-Jan-2026 16:30–16:45 sample, IEX prints MCP 2630.93 and MCV 8350.60.
Here is what the script gets:

* At the marker: MCP ≈ 2636, MCV ≈ 8340
* Where the digitized curves cross: MCP ≈ 2645, MCV ≈ 8343
* The crossing is 0.4 px from the marker

One pixel on these charts is about 30 INR/MWh and 33 MW (at 1,724 MW per tick), so
that is the resolution limit. Copies with JPEG compression and sub-pixel shifts gave the same result.

## When something fails

* **"could not read X tick labels"**: add the MW per tick for that image to
  `iex.xStepOverrides` in a `config.json`, for example `{"iex": {"xStepOverrides": {"BuySellCurve20260111_1630-1645": 1724}}}`.
  If this happens often, IEX has probably changed its chart style. Retrain the digit reader on one image:
  `node iex_wpd_batch.js --train-ocr that.png --labels 0,1724,3448,...` (list every X tick label, left to right).
* **Many rejected points**: look at the overlay, then try `dominantMargin` 50–80 in `config.json`.
* `.webp` files aren't supported. The downloader asks IEX for JPEG or PNG.
* Other chart styles still work with `"layout": "manual"` plus a `calibration` block
  or a WebPlotDigitizer project as `template`.

WebPlotDigitizer © Ankit Rohatgi / Automeris LLC, AGPL-3.0. This tool loads its engine
from the local clone; it doesn't use the online service.
