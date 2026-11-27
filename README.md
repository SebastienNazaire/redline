# Redline

A private, open-source grammar and spelling checker for Chrome and Edge. It underlines mistakes as you type in text boxes on any website and fixes them in one click, like Grammarly does. The difference: all the checking happens on your computer. Nothing you write is sent anywhere.

**Website and live demo:** https://sebastiennazaire.github.io/redline/

## Install

1. Download [`redline-extension.zip`](https://github.com/SebastienNazaire/redline/releases/latest/download/redline-extension.zip) and extract it somewhere it can stay (e.g. Documents).
2. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the extracted folder (the one containing `manifest.json`).

To update: replace the folder's contents with the new zip and click the reload arrow on Redline's card.

## What it does

- Red underlines for correctness (spelling, grammar, punctuation, confused words), blue for style.
- Hover an underline for a card with fixes; **Ignore** or **Add to dictionary** from the same card.
- A badge in the corner of the box counts suggestions; click it to see and apply them all.
- Works in `<textarea>`s and rich editors (`contenteditable`: Gmail, Outlook web, LinkedIn, Reddit, GitHub, Slack web…), including inside iframes. Fixes go through the browser's own editing commands, so **Ctrl+Z** undoes them.
- Toolbar popup: turn it off globally or per site, pick American/British/Canadian/Australian/Indian English, manage your dictionary, bring back ignored suggestions.
- Skips single-line inputs, code editors and anything marked `data-gramm="false"`.

**Not supported:** Google Docs (canvas rendering), desktop apps, languages other than English. No AI rewriting or tone detection.

## How it works

```
extension/
  manifest.json      Manifest V3
  background.js      Service worker: owns one Harper instance, answers check requests
  engine.js          Wraps Harper (shared with the website demo)
  content.js         Finds the box you're typing in, draws underlines/cards/badge in a shadow root
  popup.*            Toolbar settings
  vendor/harper/     Harper's WebAssembly build (copied from npm by `npm run vendor`)
index.html, site/    GitHub Pages site; the demo runs the real content.js with an in-page engine
tests/               End-to-end test that loads the extension into Chrome/Edge
scripts/             Vendor, icons, zip, local server
```

The grammar engine is [Harper](https://github.com/Automattic/harper), a fast, offline checker written in Rust and compiled to WebAssembly. Checks take a few milliseconds after a ~1 second warm-up.

## Develop

```sh
npm install
npm run vendor      # copy Harper into extension/vendor (after bumping harper.js)
npm run serve       # website + demo at http://127.0.0.1:8787
npm test            # loads the extension into your installed Chrome/Edge and runs checks
npm run package     # builds dist/redline-extension.zip
```

`npm test` uses a temporary browser profile; set `HEADFUL=1` to watch it, or `BROWSER=path/to/chrome` to pick a browser.

### Releasing

Bump `version` in `extension/manifest.json`, then:

```sh
npm run package     # also tags the website's script links with the new version
git commit -am "Release 0.2.0" && git push
gh release create v0.2.0 dist/redline-extension.zip --title "Redline 0.2.0" --notes "What changed"
```

The website's download button always points at the latest release.

## License

MIT for Redline. Harper is Apache-2.0 (see `extension/vendor/harper/LICENSE`).
