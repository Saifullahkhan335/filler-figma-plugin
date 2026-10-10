# Filler Figma Plugin — Figma plugin

Check the spelling of the screens you select, fix every mistake in one click, change the language of whole screens,
and fill empty image placeholders (or add missing pictures) with pictures that match what the screen is about.

- **Check spelling.** Select one or more screens (or nothing, to check the whole page) and press **Check spelling**.
  If everything is right, the plugin says **“Yes, these spellings are correct!”**. Otherwise it lists each spelling
  that needs to be fixed, with the suggested correction, the sentence it appears in and the screen it's on.
- **Fix all in one click.** **Fix all** applies every correction at once. You can also fix words one by one, pick a
  different suggestion, type your own correction, **Ignore** a word, or **Add it to your dictionary** (brand names,
  jargon). Click a sentence to jump to that layer in Figma.
- **Change language.** On the **Change language** tab, pick a language and press **Translate**. Every text layer in
  the selected screens is translated in place, or tick **Keep the original screens** to get a translated copy
  placed below them.
- **Fill empty image placeholders.** On the **Images** tab, press **Find placeholders and missing pictures**. The
  plugin finds empty image boxes: layers named like “Image”, “Photo”, “Avatar” or “Thumbnail” with nothing in them,
  plain grey boxes such as “Rectangle 12” (also with a placeholder icon in them), and circles with someone's
  initials. It reads the text around each one (the heading of the card it sits in, for example) and suggests
  matching pictures. Pick one and press **Place image**, or **Place all** at once. Change the search words if the
  suggestions don't fit.
- **Add missing pictures.** The plugin also spots pictures that should be there but aren't, and adds them:
  - in a list of similar layers (comments, product cards), one without the picture the others have gets a copy of
    that picture layer, in the same place;
  - a row of text about a person (a name with “2h ago”, a role such as “Head chef”, an @handle…) gets a round avatar
    at its start. This works in auto-layout frames, where the new layer fits in by itself.
- **The right kind of picture.** Each place is labelled **Avatar**, **Person** or **Image**. A small circle next to
  a name, an “Avatar” layer or a row about a person gets a profile picture; a bigger picture next to a name and a
  role gets a photo of that kind of person (a chef, a doctor…); anything else gets photos of what the text around it
  is about. A round bubble labelled “Pizza” gets pizza, not a face. Avatars can be photos, **Drawn** faces or
  **Initials**, and avatars that look for the same thing start on different pictures, so a list isn't one face.
  Avatars are drawn until you pick another style with Openverse (its faces are hit and miss), and photos with
  Unsplash.
- **Your styling is kept.** Fixes and translations keep each word's font, colour, size and links. A link inside a
  sentence stays a link, and sentences are translated as a whole so the grammar stays right.
- **Undo** any fix, translation or placed image with ⌘Z / Ctrl+Z in Figma.

## Run it in Figma

Development plugins run in the **Figma desktop app**.

1. If you made this plugin with Figma's “New plugin…” command it is already imported. Otherwise, in Figma open
   **Plugins → Development → Import plugin from manifest…** and choose `manifest.json` in this folder.
2. Open a design file, select some screens, then run **Plugins → Development → Filler Figma Plugin**.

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
- **Images**: photos from Openverse (no key needed), or from Unsplash with your own free access key. To get one,
  create an app at [unsplash.com/developers](https://unsplash.com/developers) and copy its Access Key.

## Services, limits and privacy

| What        | Service                                                               | Limits                                                                                  |
| ----------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Spelling    | [LanguageTool](https://languagetool.org) public API, about 30 languages | Free: 20 checks and 75 KB of text a minute. The plugin waits automatically when needed. |
| Translation | Google Translate, about 110 languages                                  | The free web endpoint needs no key but is unofficial and can be rate limited.            |
| Translation | Google Cloud Translation (optional)                                    | Needs an API key with the Cloud Translation API enabled. Paid beyond the free tier.      |
| Images      | [Openverse](https://openverse.org) photos, free for commercial use      | No key needed. About 20 searches a minute and 200 a day; each placeholder is one search. |
| Images      | [Unsplash](https://unsplash.com) photos (optional), free under the Unsplash License | Needs a free access key. A new app can make 50 requests an hour (1,000 once Unsplash approves it). Paid Unsplash+ photos are never used. |
| Avatars     | Drawn faces and initials, made in the plugin                           | No service and no limit. Free to use anywhere.                                          |

Only the text of the layers you check or translate leaves Figma. To suggest images, only a few search words taken
from the text near each placeholder are sent to Openverse, or to Unsplash if you choose it. People's names never
leave Figma: drawn avatars and initials are made in the plugin. Settings, API keys and the dictionary are stored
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
- Every image source is free. Openverse photos carry Creative Commons licences that allow commercial use, and some
  ask you to credit the author: the title, author and licence of the picked photo are shown under each placeholder,
  with a link to its page. Unsplash photos are free under the Unsplash License; the plugin credits the
  photographer, and tells Unsplash when a photo is used, as Unsplash asks.
- Placing a picture replaces the placeholder's fill and hides any placeholder icon or initials inside it. A grey box
  with text on top of it (a button or card background) is not treated as a placeholder, and neither is a small
  grey button with an icon.
- Missing pictures are only added inside frames, not inside component instances or main components. Without auto
  layout, a copied picture is only added if its place in the frame is free. Press **Skip** on anything that
  shouldn't get a picture.
- Telling a name from a heading uses a list of common first names from many countries, so “Jane Cooper” or
  “Ahmed Khan” reads as a person and “Fresh Pasta Recipes” doesn't. If a picture is of the wrong kind, type other
  search words, or switch the avatar style.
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
| `code.ts`       | Runs inside Figma: reads text, finds image placeholders, applies fixes, translations and images.  |
| `ui.html`       | The plugin window. Calls LanguageTool, Google and Openverse, and sends results to `code.ts`.        |
| `test/`         | End-to-end tests: a stand-in for Figma, a sample document and the test script.                     |

### Tests

`npm test` runs the plugin's real `code.js` and `ui.html` in headless Chrome, about a minute and 115 checks. It
needs Google Chrome installed and an internet connection, because spelling and translation use the live services.
Build first (`npm run build`) if you changed `code.ts`.

- `test/harness.html` holds a sample document: screens with typos, a link inside a sentence, a hidden layer, Lorem
  ipsum, a missing font, a button component whose label is a text property, a screen with empty image placeholders
  (and grey boxes that aren't placeholders), and a screen with missing pictures: a comment and a product card that
  lack the picture their neighbours have, a byline, a short chat, initials, a category bubble and a team photo.
  `code.js` runs on it through `test/mock-figma.js`, a stand-in for Figma's plugin API.
- `test/run.mjs` clicks through the plugin and checks the results: finding and fixing typos, styles kept, undo,
  “Yes, these spellings are correct!”, the dictionary, translating in place and as a copy, finding placeholders and
  the search words read from their context, telling avatars, people and things apart, adding missing pictures, drawn
  avatars, Unsplash (against a stand-in for its API: the key, Unsplash+ left out, credits and download reports),
  error messages and the free-service limit. It also re-checks the suggestion ranking against `test/typos.json`
  (LanguageTool's suggestions for 108 common typos).
- A screenshot of each step, in light and dark theme, is saved in `test/screenshots/`.
- `npm test -- --headed` shows the browser while it runs. `CHROME_PATH=/path/to/chrome npm test` uses another
  Chrome or Chromium.

The stand-in only imitates Figma, so after changing `code.ts`, also try the plugin in the Figma desktop app.
