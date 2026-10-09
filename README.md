# Fix Spellings — Figma plugin

Check the spelling of the screens you select, fix every mistake in one click, and change the language of whole screens.

- **Check spelling.** Select one or more screens (or nothing, to check the whole page) and press **Check spelling**.
  If everything is right, the plugin says **“Yes, these spellings are correct!”**. Otherwise it lists each spelling
  that needs to be fixed, with the suggested correction, the sentence it appears in and the screen it's on.
- **Fix all in one click.** **Fix all** applies every correction at once. You can also fix words one by one, pick a
  different suggestion, type your own correction, **Ignore** a word, or **Add it to your dictionary** (brand names,
  jargon). Click a sentence to jump to that layer in Figma.
- **Change language.** On the **Change language** tab, pick a language and press **Translate**. Every text layer in
  the selected screens is translated in place, or tick **Keep the original screens** to get a translated copy
  placed below them.
- **Your styling is kept.** Fixes and translations keep each word's font, colour, size and links. A link inside a
  sentence stays a link, and sentences are translated as a whole so the grammar stays right.
- **Undo** any fix or translation with ⌘Z / Ctrl+Z in Figma.

## Run it in Figma

Development plugins run in the **Figma desktop app**.

1. If you made this plugin with Figma's “New plugin…” command it is already imported. Otherwise, in Figma open
   **Plugins → Development → Import plugin from manifest…** and choose `manifest.json` in this folder.
2. Open a design file, select some screens, then run **Plugins → Development → Fix Spellings**.

`code.js` is built from `code.ts` and isn't stored in git, so in a fresh clone run `npm install` and
`npm run build` first. Rebuild whenever you change `code.ts` (see below).

## Settings

Open the sliders icon in the plugin's top-right corner.

- **Skip hidden layers** and **skip “Lorem ipsum” placeholder text** (both on by default).
- **Ignore words with numbers or mixed case**, such as iPhone, H2O or userName (on by default).
- **Personal dictionary**: words that are never marked as mistakes. It is saved on your computer, so it works
  in every file.
- **LanguageTool Premium** username and API key, if you have an account (removes the free limit).
- **Translation service**: free Google Translate, or Google Cloud Translation with your own API key.

## Services, limits and privacy

| What        | Service                                                               | Limits                                                                                  |
| ----------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Spelling    | [LanguageTool](https://languagetool.org) public API, about 30 languages | Free: 20 checks and 75 KB of text a minute. The plugin waits automatically when needed. |
| Translation | Google Translate, about 110 languages                                  | The free web endpoint needs no key but is unofficial and can be rate limited.            |
| Translation | Google Cloud Translation (optional)                                    | Needs an API key with the Cloud Translation API enabled. Paid beyond the free tier.      |

Only the text of the layers you check or translate leaves Figma. Settings, API keys and the dictionary are stored
locally with `figma.clientStorage`.

If you plan to publish the plugin to the Figma Community, use Google Cloud Translation (or another official API)
rather than the free endpoint.

## Notes

- Spelling suggestions are re-ranked by how words are usually mistyped (swapped letters, missing or doubled
  letters), so “Fix all” picks the intended word more often. On 108 common typos the first suggestion is right
  104 times, and the right word is always among the first three.
- Auto-detect works best with a sentence or more. For a single button label, choose the language in the
  **Language** menu if the result looks wrong (the detected language is shown with the results).
- Text in a component instance is changed as an override on that instance. Text bound to a component property
  is changed through the property.
- Layers whose font is missing can't be edited. Install the font, then fix them.
- After translating into a non-Latin script (Arabic, Chinese, Hindi, Urdu…), make sure your fonts include those
  characters. Right-to-left languages may also need their text alignment changed.

## Development

```bash
npm install        # TypeScript, the Figma typings, ESLint and the test runner
npm run build      # compile code.ts → code.js
npm run watch      # rebuild on every save
npm run lint       # check code.ts with Figma's recommended rules
npm test           # run the end-to-end tests (see below)
```

| File            | What it does                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `manifest.json` | Plugin settings: entry files, and the only domains the plugin may contact.                         |
| `code.ts`       | Runs inside Figma: reads text from the selection and applies fixes and translations.              |
| `ui.html`       | The plugin window. Calls LanguageTool and Google, and sends results to `code.ts`.                  |
| `test/`         | End-to-end tests: a stand-in for Figma, a sample document and the test script.                     |

### Tests

`npm test` runs the plugin's real `code.js` and `ui.html` in headless Chrome, about a minute and 62 checks. It
needs Google Chrome installed and an internet connection, because spelling and translation use the live services.
Build first (`npm run build`) if you changed `code.ts`.

- `test/harness.html` holds a sample document: screens with typos, a link inside a sentence, a hidden layer, Lorem
  ipsum, a missing font and a button component whose label is a text property. `code.js` runs on it through
  `test/mock-figma.js`, a stand-in for Figma's plugin API.
- `test/run.mjs` clicks through the plugin and checks the results: finding and fixing typos, styles kept, undo,
  “Yes, these spellings are correct!”, the dictionary, translating in place and as a copy, error messages and the
  free-service limit. It also re-checks the suggestion ranking against `test/typos.json` (LanguageTool's
  suggestions for 108 common typos).
- A screenshot of each step, in light and dark theme, is saved in `test/screenshots/`.
- `npm test -- --headed` shows the browser while it runs. `CHROME_PATH=/path/to/chrome npm test` uses another
  Chrome or Chromium.

The stand-in only imitates Figma, so after changing `code.ts`, also try the plugin in the Figma desktop app.
