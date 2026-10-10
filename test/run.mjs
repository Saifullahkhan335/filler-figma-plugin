// End-to-end tests for the Filler Figma Plugin plugin.
//
// Runs the plugin's real code.js and ui.html in headless Chrome. code.js works on a mock of the Figma plugin API
// (mock-figma.js) holding the sample document in harness.html, and ui.html runs in an iframe connected to it the
// way Figma connects them. Spelling and translation use the live LanguageTool and Google services, so the tests
// need an internet connection.
//
//   npm test                    run every check (about a minute)
//   npm test -- --headed        watch the run in a browser window
//   CHROME_PATH=… npm test      use a specific Chrome or Chromium instead of the installed Google Chrome
//
// A screenshot of each step is saved in test/screenshots/.

import puppeteer from 'puppeteer-core';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCREENSHOTS = path.join(HERE, 'screenshots');
const HEADED = process.argv.includes('--headed');

// The colours Figma gives a plugin in its dark theme, to look at the UI in dark mode.
const DARK_THEME = {
  '--figma-color-bg': '#2c2c2c',
  '--figma-color-bg-secondary': '#383838',
  '--figma-color-bg-tertiary': '#444444',
  '--figma-color-bg-hover': '#383838',
  '--figma-color-bg-brand': '#0c8ce9',
  '--figma-color-bg-brand-hover': '#0a6dc2',
  '--figma-color-bg-brand-tertiary': '#163a57',
  '--figma-color-bg-success-tertiary': '#1d4b31',
  '--figma-color-bg-danger-tertiary': '#5a2a24',
  '--figma-color-bg-warning-tertiary': '#5a4519',
  '--figma-color-text': '#ffffff',
  '--figma-color-text-secondary': 'rgba(255, 255, 255, 0.7)',
  '--figma-color-text-tertiary': 'rgba(255, 255, 255, 0.4)',
  '--figma-color-text-onbrand': '#ffffff',
  '--figma-color-text-brand': '#7cc4f8',
  '--figma-color-text-success': '#79d297',
  '--figma-color-text-danger': '#fca397',
  '--figma-color-border': '#444444',
  '--figma-color-border-selected': '#0c8ce9',
  '--figma-color-icon-secondary': 'rgba(255, 255, 255, 0.7)',
  '--figma-color-icon-danger': '#f24822',
};

// The styles of the "Terms" sentence in harness.html: plain text with two links.
const TERMS_STYLES = ['Regular/grey', 'Medium/blue/link', 'Regular/grey', 'Medium/blue/link', 'Regular/grey'];

const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function check(name, ok, detail = '') {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

await main();

async function main() {
  mkdirSync(SCREENSHOTS, { recursive: true });
  const profile = mkdtempSync(path.join(tmpdir(), 'filler-figma-plugin-test-'));
  let browser;
  try {
    browser = await launchChrome(profile);
    await runChecks(browser);
  } catch (error) {
    check('the test run finished', false, error.setup ? error.message : error.stack || error.message);
  } finally {
    await browser?.close();
    rmSync(profile, { recursive: true, force: true });
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed. Screenshots: ${path.relative(process.cwd(), SCREENSHOTS)}/`);
  process.exit(failed ? 1 : 0);
}

async function launchChrome(profile) {
  try {
    return await puppeteer.launch({
      ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
      headless: !HEADED,
      userDataDir: profile,
      args: ['--allow-file-access-from-files', '--no-first-run', '--no-default-browser-check'],
    });
  } catch (error) {
    const problem = new Error(`Couldn't start Chrome. Install Google Chrome, or set CHROME_PATH to a Chrome or Chromium executable.\n        ${error.message}`);
    problem.setup = true; // no stack trace needed
    throw problem;
  }
}

async function runChecks(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 380, height: 640, deviceScaleFactor: 2 });

  // Collect anything that goes wrong in the page. The offline check's own network errors are expected, and so are
  // Openverse previews whose source is gone: the plugin leaves those photos out.
  const problems = [];
  const expected = (message, url = '') => message.includes('ERR_INTERNET_DISCONNECTED')
    || (message.includes('ERR_BLOCKED_BY_ORB') && /^https:\/\/api\.openverse\.org\/v1\/images\/[^/]+\/thumb\//.test(url));
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type()) && !expected(message.text())) problems.push(`console.${message.type()}: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText || '';
    if (!expected(reason, request.url())) problems.push(`request failed: ${request.url()} ${reason}`);
  });

  await page.goto(pathToFileURL(path.join(HERE, 'harness.html')).href);
  const ui = await page.waitForFrame((frame) => frame.url().endsWith('/ui.html'), { timeout: 10000 });
  await ui.waitForSelector('#selection .selection-title');

  // ---- helpers

  const text = (selector) => ui.$eval(selector, (el) => el.textContent.replace(/\s+/g, ' ').trim()).catch(() => null);

  /** Waits until an element's text is `expected` (a string or a RegExp), then returns its text either way. */
  const waitForText = async (selector, expected, timeout = 60000) => {
    const pattern = expected instanceof RegExp ? [expected.source, expected.flags] : null;
    await ui.waitForFunction((sel, exact, regexp) => {
      const el = document.querySelector(sel);
      const value = el && el.textContent.replace(/\s+/g, ' ').trim();
      return value != null && (regexp ? new RegExp(...regexp).test(value) : value === exact);
    }, { timeout }, selector, pattern ? null : expected, pattern).catch(() => {});
    return text(selector);
  };

  /** Waits for a check or translation to finish and returns the title of its result. */
  const waitForResult = async (container, timeout = 90000) => {
    const title = `${container} .state-title, ${container} .summary-title`;
    await ui.waitForFunction((c, t) => !document.querySelector(`${c} .working`) && document.querySelector(t), { timeout }, container, title);
    return text(title);
  };

  /** Selects layers "in Figma" and waits for the plugin to show the new selection. */
  const select = async (names) => {
    await page.evaluate((list) => mock.select(list), names);
    const title = names.length === 0 ? 'Nothing selected' : names.length === 1 ? names[0] : `${names.length} screens selected`;
    await waitForText('.selection-title', title, 5000);
  };

  const dump = (name) => page.evaluate((layerName) => mock.dump(mock.byName(layerName)), name);
  const layer = (frame, name) => frame?.children.find((child) => child.name === name) ?? { text: null, runs: [] };
  const shot = (name) => page.screenshot({ path: path.join(SCREENSHOTS, `${name}.png`) });

  // ---- 1. Opening with nothing selected offers to check the whole page.

  await select([]);
  check('nothing selected: offers to check the whole page', (await text('#check')) === 'Check the whole page', await text('#check'));
  await shot('01-idle');

  // ---- 2. Checking three screens finds every typo, with the right correction first.

  await select(['Login', 'Profile', 'Done']);
  check('the selection shows 12 text layers', (await text('.selection-detail')) === '12 text layers', await text('.selection-detail'));
  await ui.click('#check');
  const summary = await waitForResult('#spell-results');
  const issues = await ui.$$eval('.issue', (cards) => cards.map((card) => ({
    word: card.querySelector('.issue-word').textContent,
    replacement: card.querySelector('.issue-input').value,
    where: card.querySelector('.issue-where').textContent.replace(/\s+/g, ' ').trim(),
  })));
  console.log(`        ${summary}: ${issues.map((issue) => `${issue.word} → ${issue.replacement}`).join(', ')}`);
  const typos = {
    Wellcome: 'Welcome', Plese: 'Please', emial: 'email', adress: 'address', recieve: 'receive',
    Contiune: 'Continue', Servcie: 'Service', Profle: 'Profile', Notifcations: 'Notifications',
  };
  for (const [typo, fix] of Object.entries(typos)) {
    const issue = issues.find((i) => i.word === typo);
    check(`finds "${typo}" and suggests "${fix}"`, issue?.replacement === fix, issue ? issue.replacement : 'not found');
  }
  check('skips the hidden layer and the Lorem ipsum text', !issues.some((i) => /Thsi|Lorem|ipsum/.test(i.word)));
  check('ignores iPhone and iPad', !issues.some((i) => /iPhone|iPad/.test(i.word)));
  const contiune = issues.filter((i) => i.word === 'Contiune');
  check('shows both "Contiune" in one card', contiune.length === 1 && contiune[0].where.includes('1 of 2'), contiune.map((i) => i.where).join(' | '));
  check('offers to fix them all at once', /^Fix all \d+ mistakes$/.test(await text('#footer .btn')), await text('#footer .btn'));
  await shot('02-mistakes');
  await ui.evaluate((theme) => Object.entries(theme).forEach(([name, value]) => document.documentElement.style.setProperty(name, value)), DARK_THEME);
  await shot('02-mistakes-dark');
  await ui.evaluate((theme) => Object.keys(theme).forEach((name) => document.documentElement.style.removeProperty(name)), DARK_THEME);

  // ---- 3. "Fix all" fixes every mistake, keeps the styling, and is a single undo step.

  await ui.click('#footer .btn');
  const fixed = await waitForText('#spell-results .state-title', 'All spelling mistakes are fixed!', 15000);
  check('Fix all: says every mistake is fixed', fixed === 'All spelling mistakes are fixed!', fixed);
  await shot('03-fixed');
  const login = await dump('Login');
  const profile = await dump('Profile');
  const expectText = (frame, name, expected) => {
    const actual = layer(frame, name).text;
    check(`"${name}" reads ${JSON.stringify(expected)}`, actual === expected, JSON.stringify(actual));
  };
  expectText(login, 'Title', 'Welcome back');
  expectText(login, 'Subtitle', 'Please enter your email address to receive a sign-in link.');
  expectText(login, 'Button label', 'Continue');
  expectText(profile, 'Profile button', 'Continue');
  expectText(profile, 'Menu', 'Notifications\nPrivacy\nLanguage');
  expectText(login, 'Terms', 'By signing up you agree to our Terms of Service and Privacy Policy.');
  const termsRuns = layer(login, 'Terms').runs;
  check('the word fixed inside a link keeps the link style', termsRuns[1]?.[0] === 'Terms of Service' && same(termsRuns.map((r) => r[1]), TERMS_STYLES), JSON.stringify(termsRuns));
  expectText(login, 'Hidden hint', 'Thsi hint is hidden');
  const log = await page.evaluate(() => mock.log);
  check('one undo step and a Figma notification', log.commitUndo === 1 && /^Fixed \d+ spelling mistakes$/.test(log.notify.at(-1)), `${log.commitUndo} undo step(s), "${log.notify.at(-1)}"`);

  // ---- 4. Checking again confirms the spellings are correct.

  await ui.click('[data-action="recheck"]');
  const recheck = await waitForResult('#spell-results');
  check('check again: "Yes, these spellings are correct!"', recheck === 'Yes, these spellings are correct!', recheck);
  const skipped = await text('#spell-results .state');
  check('says what it skipped', skipped.includes('Skipped 1 hidden layer and 1 Lorem ipsum layer.'), skipped);
  await shot('04-correct');

  // ---- 5. A layer whose font is missing can't be changed, and the plugin says why.

  await select(['Fonts']);
  await ui.click('#check');
  await waitForResult('#spell-results');
  await ui.click('.issue [data-action="fix"]');
  const fontError = await waitForText('.issue-error', 'A font used in this layer is missing', 10000);
  check('missing font: explains why it couldn\'t fix the word', fontError === 'A font used in this layer is missing', fontError);
  await shot('05-missing-font');

  // ---- 6. A button label bound to a component property is fixed through the instance.

  await select(['Buttons']);
  await ui.click('#check');
  await waitForResult('#spell-results');
  const buttonTypo = await text('.issue-word');
  await ui.click('#footer .btn');
  await waitForText('#spell-results .state-title', 'All spelling mistakes are fixed!', 15000);
  const label = layer(await dump('Primary button'), 'Label');
  check('component property: "Sumbit" becomes "Submit" through the instance', buttonTypo === 'Sumbit' && label.text === 'Submit', `${buttonTypo} → ${label.text}`);
  check('component property: the label keeps its style', same(label.runs, [['Submit', 'Semi Bold/white']]), JSON.stringify(label.runs));

  // ---- 7. Add to dictionary, step through repeated mistakes, ignore, then check again.

  await select(['Extra']);
  await ui.click('#check');
  await waitForResult('#spell-results');
  const words = () => ui.$$eval('.issue-word', (els) => els.map((el) => el.textContent));
  const card = async (word) => `.issue:nth-child(${(await words()).indexOf(word) + 1})`;
  check('finds "Acmeify" and "teh"', same((await words()).sort(), ['Acmeify', 'teh']), (await words()).join(', '));
  await ui.click(`${await card('Acmeify')} [data-action="learn"]`);
  check('Add to dictionary takes the word off the list', !(await words()).includes('Acmeify'));
  await ui.click(`${await card('teh')} [data-action="next"]`);
  await waitForText('.selection-title', 'Line 3', 5000);
  const focused = await page.evaluate(() => mock.log.focused.at(-1));
  const place = await text('.issue-count');
  const selection = await text('.selection-title');
  check('next place: shows "2 of 2" and selects that layer in Figma', place === '2 of 2' && focused?.[0] === 'Line 3' && selection === 'Line 3', `${place}, zoomed to ${focused}, selection "${selection}"`);
  check('the sentence shown follows the place', (await text('.issue-context')) === 'Read teh guide first.', await text('.issue-context'));
  await ui.click('[data-action="ignore"]');
  const nothingLeft = await text('#spell-results .state-title');
  check('Ignore on the last word: "Nothing left to fix"', nothingLeft === 'Nothing left to fix', nothingLeft);
  await ui.click('[data-action="recheck"]');
  const extraRecheck = await waitForResult('#spell-results');
  check('check again skips dictionary and ignored words, on the same screen', extraRecheck === 'Yes, these spellings are correct!', extraRecheck);

  // ---- 8. Translating a screen to French in place keeps the styling and the grammar.

  await ui.click('[data-tab="translate"]');
  await select(['Login']);
  await ui.select('#translate-to', 'fr');
  check('the button names the language', (await text('#translate')) === 'Translate to French', await text('#translate'));
  await ui.click('#translate');
  const translated = await waitForResult('#translate-results');
  check('translate: "Changed to French"', translated === 'Changed to French', translated);
  const french = await dump('Login');
  console.log(`        ${french.children.map((child) => `${child.name}: ${JSON.stringify(child.text)}`).join(' | ')}`);
  check('the title is translated', layer(french, 'Title').text !== 'Welcome back', layer(french, 'Title').text);
  const frenchTerms = layer(french, 'Terms');
  check('both links keep their style', same(frenchTerms.runs.map((r) => r[1]), TERMS_STYLES), JSON.stringify(frenchTerms.runs));
  check('the sentence with links is translated as a whole ("nos conditions", not "notre conditions")', frenchTerms.text && !/notre conditions/i.test(frenchTerms.text), frenchTerms.text);
  check('the hidden layer and Lorem ipsum are left alone', layer(french, 'Hidden hint').text === 'Thsi hint is hidden' && layer(french, 'Placeholder').text?.startsWith('Lorem ipsum'));
  await shot('08-translated');

  // ---- 9. "Keep the original screens" translates a copy placed below the original.

  await select(['Profile']);
  await ui.click('input[data-setting="duplicate"]');
  await ui.select('#translate-to', 'de');
  await ui.click('#translate');
  const copyTitle = await waitForResult('#translate-results');
  check('copy: "Created a German copy"', copyTitle === 'Created a German copy', copyTitle);
  const tree = await page.evaluate(() => mock.dump());
  const original = tree.children.find((child) => child.name === 'Profile');
  const germanCopy = tree.children.find((child) => child.name === 'Profile — German');
  check('the copy sits below the original, 200 px apart', germanCopy?.x === 475 && germanCopy?.y === 812 + 200, germanCopy ? `x ${germanCopy.x}, y ${germanCopy.y}` : 'no copy');
  check('the copy comes right after the original in the layers list', germanCopy && tree.children.indexOf(germanCopy) === tree.children.indexOf(original) + 1);
  check('the original is unchanged', layer(original, 'Header').text === 'Profile settings', layer(original, 'Header').text);
  console.log(`        ${(germanCopy?.children ?? []).map((child) => `${child.name}: ${JSON.stringify(child.text)}`).join(' | ')}`);
  const germanMenu = layer(germanCopy, 'Menu').text;
  check('the copy is translated and keeps its lines', layer(germanCopy, 'Header').text !== 'Profile settings' && germanMenu?.split('\n').length === 3, JSON.stringify(germanMenu));
  const copySelected = await waitForText('.selection-title', 'Profile — German', 5000);
  check('the copy is selected in Figma', copySelected === 'Profile — German', copySelected);
  await shot('09-translated-copy');

  // ---- 10. Fitting translations back onto mixed-style lines (synthetic lines, no network).

  const alignment = await ui.evaluate(() => {
    const PLAIN = 0;
    const LINK = 1;
    const BOLD = 2;
    const line = (parts) => {
      let position = 0;
      return parts.map(([text, style]) => {
        const run = { start: position, end: position + text.length, text, style, line: 0 };
        position += text.length;
        return run;
      });
    };
    // Applies translation units the way code.ts does and returns the resulting style runs.
    const apply = (runs, units) => {
      const chars = runs.flatMap((run) => run.text.split('').map((c) => ({ c, style: run.style })));
      for (const unit of [...units].sort((a, b) => b.start - a.start)) {
        const style = chars[Math.max(0, unit.end - 1)].style;
        chars.splice(unit.start, unit.end - unit.start, ...unit.translated.split('').map((c) => ({ c, style })));
      }
      const out = [];
      for (const ch of chars) {
        const last = out[out.length - 1];
        if (last && last[1] === ch.style) last[0] += ch.c;
        else out.push([ch.c, ch.style]);
      }
      return out.map(([text, style]) => `${['P', 'L', 'B'][style]}:"${text}"`).join(' ');
    };
    const terms = line([['By signing up you agree to our ', PLAIN], ['Terms of Service', LINK], [' and ', PLAIN], ['Privacy Policy', LINK], ['.', PLAIN]]);
    const termsWords = [
      ['By signing up you agree to our', 'En vous inscrivant, vous acceptez notre'], ['Terms of Service', "Conditions d'utilisation"],
      ['and', 'et'], ['Privacy Policy', 'Politique de confidentialité'],
    ];
    const terms1 = new Map([...termsWords, ['By signing up you agree to our Terms of Service and Privacy Policy.', "En vous inscrivant, vous acceptez nos Conditions d'utilisation et notre Politique de confidentialité."]]);
    const terms2 = new Map([...termsWords, ['By signing up you agree to our Terms of Service and Privacy Policy.', "X Politique de confidentialité Y Conditions d'utilisation Z."]]);
    const leading = line([['Terms', BOLD], [' apply to everyone', PLAIN]]);
    const leadingWords = new Map([['Terms apply to everyone', "Les conditions s'appliquent à tous"], ['Terms', 'Conditions'], ['apply to everyone', "s'appliquent à tous"]]);
    const count = line([['You have ', PLAIN], ['3', BOLD], [' new messages', PLAIN]]);
    const countWords = new Map([['You have 3 new messages', 'Vous avez 3 nouveaux messages'], ['You have', 'Vous avez'], ['new messages', 'nouveaux messages']]);
    return {
      aligned: apply(terms, translationUnits(terms, terms1)),
      reordered: apply(terms, translationUnits(terms, terms2)),
      leading: apply(leading, translationUnits(leading, leadingWords)),
      number: apply(count, translationUnits(count, countWords)),
    };
  });
  check('mixed styles: the whole sentence is used, links keep their style', alignment.aligned === `P:"En vous inscrivant, vous acceptez nos " L:"Conditions d'utilisation" P:" et notre " L:"Politique de confidentialité" P:"."`, alignment.aligned);
  check('mixed styles: phrases in a different order fall back to run by run', alignment.reordered === `P:"En vous inscrivant, vous acceptez notre " L:"Conditions d'utilisation" P:" et " L:"Politique de confidentialité" P:"."`, alignment.reordered);
  check('mixed styles: words in front of a leading styled phrase fall back to run by run', alignment.leading === `B:"Conditions" P:" s'appliquent à tous"`, alignment.leading);
  check('mixed styles: a bold number stays bold, in place', alignment.number === `P:"Vous avez " B:"3" P:" nouveaux messages"`, alignment.number);

  // ---- 11. Suggestion ranking on 108 common typos (LanguageTool's suggestions, saved in typos.json).

  const typoList = JSON.parse(readFileSync(path.join(HERE, 'typos.json'), 'utf8')).filter((t) => t.suggestions?.length);
  const ranking = await ui.evaluate((list) => {
    let first = 0;
    let topThree = 0;
    const wrong = [];
    for (const { typo, want, suggestions } of list) {
      const ranked = rankSuggestions(typo, suggestions);
      if (ranked[0] === want) first++;
      else wrong.push(`${typo} → ${ranked[0]}`);
      if (ranked.slice(0, 3).includes(want)) topThree++;
    }
    return { first, topThree, total: list.length, wrong };
  }, typoList);
  check(`ranking: the intended word comes first for at least 104 of ${ranking.total} typos`, ranking.first >= 104, `${ranking.first}/${ranking.total}; first is wrong for ${ranking.wrong.join(', ')}`);
  check('ranking: the intended word is always in the top 3', ranking.topThree === ranking.total, `${ranking.topThree}/${ranking.total}`);

  // ---- 12. Offline: a clear message and a way to try again.

  await ui.click('[data-tab="spell"]');
  await page.setRequestInterception(true);
  const goOffline = (request) => (request.url().includes('languagetool') ? request.abort('internetdisconnected') : request.continue());
  page.on('request', goOffline);
  await ui.click('#check');
  const offline = await waitForText('#spell-results .state-text', /^Couldn't reach LanguageTool/, 15000);
  check('offline: explains the problem', offline === "Couldn't reach LanguageTool. Check your internet connection and try again.", offline);
  check('offline: offers "Try again"', (await text('#spell-results .btn')) === 'Try again', await text('#spell-results .btn'));
  await shot('12-offline');
  page.off('request', goOffline);
  await page.setRequestInterception(false);

  // ---- 13. Google Cloud Translation chosen without an API key.

  await ui.click('[data-tab="settings"]');
  await ui.click('input[value="google-cloud"]');
  check('choosing Google Cloud shows the API key field', await ui.$eval('#google-key-field', (el) => !el.hidden));
  await ui.click('[data-tab="translate"]');
  await ui.click('#translate');
  const keyError = await waitForText('#translate-results .state-text', /^Add your Google Cloud API key/, 5000);
  check('Google Cloud without a key: says to add one', keyError === 'Add your Google Cloud API key in Settings, or switch to the free Google Translate.', keyError);
  await ui.click('[data-tab="settings"]');
  await ui.click('input[value="google"]');

  // ---- 14. The free LanguageTool limit: waits with a countdown, then carries on.

  const limiter = await ui.evaluate(async () => {
    freeRequests.length = 0; // forget this run's real requests
    const almostAMinuteAgo = Date.now() - FREE_LIMIT.windowMs + 1500;
    for (let i = 0; i < FREE_LIMIT.requests; i++) freeRequests.push({ time: almostAMinuteAgo, bytes: 100 });
    const statuses = [];
    const started = Date.now();
    await waitForFreeQuota(100, (status) => statuses.push(status));
    return { waited: Date.now() - started, statuses };
  });
  check('rate limit: waits for the minute to pass, with a countdown',
    limiter.waited >= 1000 && limiter.waited < 4000 && /^Waiting for the free LanguageTool limit… \ds$/.test(limiter.statuses[0]),
    `waited ${limiter.waited} ms, showing "${limiter.statuses[0]}"`);

  // ---- 15. Settings: the dictionary, saved with figma.clientStorage.

  await ui.type('#new-word', 'Figma');
  await ui.click('form[data-form="add-word"] button');
  check('adds a word to the dictionary', (await text('#dictionary')).includes('Figma'), await text('#dictionary'));
  await shot('15-settings');
  await sleep(500); // settings are saved a moment after the last change
  const saved = await page.evaluate(() => mock.storage.settings);
  check('settings are saved', saved?.dictionary.includes('Figma') && saved.dictionary.includes('Acmeify') && saved.translateTo === 'de',
    JSON.stringify(saved && { dictionary: saved.dictionary, translateTo: saved.translateTo }));

  // ---- 16. Image placeholders: finds the empty ones, reads what they're about, and fills them with photos.

  await ui.click('[data-tab="images"]');
  await select(['Recipes']);
  await ui.click('#find-placeholders');
  await ui.waitForSelector('#image-results .placeholder, #image-results .state-title', { timeout: 10000 });
  const cards = () => ui.evaluate(() => [...document.querySelectorAll('.placeholder')].map((el, i) => ({
    name: el.querySelector('.ph-name').textContent.trim(),
    kind: el.querySelector('.ph-kind').textContent.trim(),
    query: state.images.cards[i].query, // drawn avatars show no search words
    reason: el.querySelector('.ph-reason').textContent.trim(),
  })));
  const found = await cards();
  console.log(`        ${found.map((c) => `${c.name}: "${c.query}"`).join(' | ')}`);
  check('placeholders: finds the grey hero, the empty thumbnail and the avatar', same(found.map((c) => c.name), ['Rectangle 1', 'Thumbnail', 'Ellipse 3']),
    found.map((c) => c.name).join(', '));
  check('placeholders: skips the photo, the divider and the button background', !found.some((c) => ['Photo', 'Rectangle 7', 'Rectangle 9'].includes(c.name)));
  check('context: the hero searches for the heading below it', found[0]?.query === 'fresh pasta recipes' && found[0].reason.includes('Fresh pasta recipes'), found[0] && `${found[0].query} (${found[0].reason})`);
  check('context: the thumbnail searches for its card title, not the small print', found[1]?.query === 'mountain cabin weekend', found[1]?.query);
  check('context: a small circle next to a name is a profile picture', found[2]?.kind === 'Avatar' && found[2].query === 'headshot' && found[2].reason.includes('Maria Lopez'),
    found[2] && `${found[2].kind}: ${found[2].query} (${found[2].reason})`);
  const avatarStyle = await text('.placeholder:nth-child(3) .segment[aria-pressed="true"]');
  check('with Openverse, avatars are drawn until you pick photos', avatarStyle === 'Drawn', avatarStyle);

  const queries = await ui.evaluate(() => {
    const base = { width: 300, height: 160, round: false, nearby: [], title: '', screen: 'Home – Mobile' };
    return {
      named: subjectFor({ ...base, name: 'Hero image – mountain lake' }).query,
      camel: subjectFor({ ...base, name: 'imgCoffeeBeans' }).query,
      title: subjectFor({ ...base, name: 'Rectangle 4', title: 'Discover Iceland' }).query,
      screen: subjectFor({ ...base, name: 'Image', screen: 'Ocean beach – Desktop' }).query,
      nothing: subjectFor({ ...base, name: 'Image' }).query,
    };
  });
  check('context: a descriptive layer name wins ("Hero image – mountain lake")', queries.named === 'mountain lake', queries.named);
  check('context: camelCase layer names are read as words', queries.camel === 'coffee beans', queries.camel);
  check('context: falls back to the screen title, then the screen name', queries.title === 'iceland' && queries.screen === 'ocean beach', `${queries.title} / ${queries.screen}`);
  check('context: with nothing to go on, suggests general photos', queries.nothing === 'nature', queries.nothing);

  const people = await ui.evaluate(() => {
    const near = (...texts) => texts.map(([text, distance = 8, size = 14]) => ({ text, distance, size }));
    const subject = (p) => {
      const s = subjectFor({ name: 'Rectangle 5', round: false, nearby: [], title: '', screen: 'Feed', ...p });
      return `${s.kind}: ${s.query}`;
    };
    return {
      names: ['Jane Cooper', 'Ahmed Khan', 'María José de la Cruz', '@jane', 'Fresh Pasta Recipes', 'Ice Cream', 'Leather backpack'].map((t) => looksLikeName(t)),
      letters: ['Jane Cooper', 'María José de la Cruz', '@jane'].map(initialsOf),
      named: subject({ width: 40, height: 40, round: true, nearby: near(['Jane Cooper'], ['2h ago']) }),
      alone: subject({ width: 40, height: 40, round: true, nearby: near(['Settings', 200]) }),
      bubble: subject({ width: 64, height: 64, round: true, nearby: near(['Pizza']) }),
      cart: subject({ width: 64, height: 64, nearby: near(['Organic Bananas'], ['$2.99']) }),
      team: subject({ width: 200, height: 240, nearby: near(['Marco Rossi', 12, 16], ['Head chef', 36]) }),
      rows: [near(['Sara Ali'], ['Online']), near(['Home'], ['Shop'], ['About']), near(['Jane Cooper'], ['Loved this recipe!'])].map(isAboutPerson),
      signals: ['2h ago', 'Yesterday', '2:45 PM', 'Mar 12, 2024', '@jane', 'jane@example.com', '1.2k followers', '$2.99', 'Pizza'].map(hasPersonSignal),
      initials: [
        { name: 'Avatar', initials: 'SK', nearby: [] },
        { name: 'Ellipse 2', initials: 'AB', nearby: near(['Anna Brown']) },
        { name: 'Frame 7', initials: 'A', nearby: near(['Paris is the capital of France']) },
      ].map(isForPerson),
    };
  });
  check('names: tells names ("Ahmed Khan", "@jane") from headings ("Fresh Pasta Recipes")', same(people.names, [true, true, true, true, false, false, false]), JSON.stringify(people.names));
  check('names: initials', same(people.letters, ['JC', 'MC', 'J']), people.letters.join(', '));
  check('kinds: a small circle next to a name, or alone, is an avatar', people.named === 'avatar: headshot' && people.alone === 'avatar: headshot', `${people.named} / ${people.alone}`);
  check('kinds: a circle labelled "Pizza" and a cart thumbnail are things', people.bubble === 'thing: pizza' && people.cart === 'thing: organic bananas', `${people.bubble} / ${people.cart}`);
  check('kinds: a bigger picture next to a name and a role is a photo of that person', people.team === 'person: chef', people.team);
  check('kinds: a row is about a person with a name and a sign of one ("Online")', same(people.rows, [true, false, false]), JSON.stringify(people.rows));
  check('signs of a person: times, dates, handles, emails, followers (not prices or words)',
    same(people.signals, [true, true, true, true, true, true, true, false, false]), JSON.stringify(people.signals));
  check('letters in a circle are initials in an "Avatar" layer or next to a name, not a quiz answer', same(people.initials, [true, true, false]), JSON.stringify(people.initials));

  await ui.waitForFunction(() => document.querySelectorAll('.placeholder .ph-status').length === 0, { timeout: 120000 }).catch(() => {});
  const thumbs = await ui.$$eval('.placeholder', (els) => els.map((el) => el.querySelectorAll('.thumb').length));
  check('suggests photos for every placeholder', thumbs.length === 3 && thumbs.every((n) => n >= 3), thumbs.join(', '));
  await ui.waitForFunction(() => [...document.querySelectorAll('.thumb img')].slice(0, 3).every((img) => img.complete), { timeout: 30000 }).catch(() => {});
  await shot('16-placeholders');
  await ui.evaluate((theme) => Object.entries(theme).forEach(([name, value]) => document.documentElement.style.setProperty(name, value)), DARK_THEME);
  await shot('16-placeholders-dark');
  await ui.evaluate((theme) => Object.keys(theme).forEach((name) => document.documentElement.style.removeProperty(name)), DARK_THEME);

  const undoBefore = await page.evaluate(() => mock.log.commitUndo);
  await ui.click('.placeholder:nth-child(1) .thumb:nth-child(2)');
  await ui.click('.placeholder:nth-child(1) [data-action="ph-place"]');
  await ui.waitForSelector('.placeholder:nth-child(1) .ph-placed', { timeout: 60000 }).catch(() => {});
  const hero = await page.evaluate(() => ({ fills: mock.byName('Rectangle 1').fills, images: mock.log.images }));
  check('place: the hero is filled with the photo, cropped to fit', hero.fills.length === 1 && hero.fills[0].type === 'IMAGE' && hero.fills[0].scaleMode === 'FILL', JSON.stringify(hero.fills));
  check('place: the photo is downloaded and handed to Figma', hero.images.length === 1 && hero.images[0] > 10000, `${hero.images[0]} bytes`);
  check('place: the button reads "Place all 2 images" for the rest', (await text('#footer .btn')) === 'Place all 2 images', await text('#footer .btn'));
  await ui.click('#footer .btn');
  await ui.waitForFunction(() => document.querySelectorAll('.ph-placed').length === 3, { timeout: 90000 }).catch(() => {});
  const filled = await page.evaluate(() => ['Thumbnail', 'Ellipse 3', 'Image icon'].map((name) => mock.byName(name)).map((node) => ({ fill: node.fills[0]?.type, visible: node.visible })));
  check('place all: the thumbnail and the avatar get photos', filled[0].fill === 'IMAGE' && filled[1].fill === 'IMAGE', JSON.stringify(filled));
  check('place all: the placeholder icon inside the thumbnail is hidden', filled[2].visible === false);
  const placeLog = await page.evaluate(() => mock.log);
  check('each placing is one undo step, with a notification', placeLog.commitUndo === undoBefore + 2 && placeLog.notify.at(-1) === 'Placed 2 images', `${placeLog.commitUndo - undoBefore} steps, "${placeLog.notify.at(-1)}"`);
  await shot('16-placed');
  await ui.click('#find-placeholders');
  const none = await waitForText('#image-results .state-title', 'No empty placeholders', 10000);
  check('looking again: "No empty placeholders"', none === 'No empty placeholders', none);

  // ---- 17. Missing pictures, and the kind of picture each place needs: avatars for people, photos of people, things.

  await select(['Community']);
  await ui.click('#find-placeholders');
  await ui.waitForSelector('#image-results .placeholder, #image-results .state-title', { timeout: 10000 });
  const spots = await cards();
  console.log(`        ${spots.map((c) => `${c.name} (${c.kind}): "${c.query}"`).join(' | ')}`);
  check('missing pictures: the comment and the product card that lack one, and the byline about a person',
    ['Comment', 'Byline', 'Product card'].every((name) => spots.filter((c) => c.name === name).length === 1), spots.map((c) => c.name).join(', '));
  check('placeholders: circles with initials and grey boxes with a placeholder icon', spots.some((c) => c.name === 'Avatar') && spots.some((c) => c.name === 'Frame 31'));
  check('skips the icon button, the menu, and the comments and cards that have a picture',
    !spots.some((c) => ['Frame 32', 'Nav', 'Header', 'Image'].includes(c.name)) && spots.length === 9, `${spots.length} found`);
  check('each gets the right kind of picture', same(spots.map((c) => `${c.name}: ${c.kind}: ${c.query}`), [
    'Comment: Avatar: headshot', 'Byline: Avatar: headshot', 'Avatar: Avatar: headshot', 'Ellipse 9: Image: pizza',
    'Frame 31: Image: summer picnic ideas', 'Product card: Image: leather backpack', 'Rectangle 20: Person: chef',
    'Message: Avatar: headshot', 'Message: Avatar: headshot',
  ]), spots.map((c) => `${c.name}: ${c.kind}: ${c.query}`).join(' | '));
  check('missing pictures say why', spots[0]?.reason.startsWith('The other “Comment” layers have a picture') && spots[1]?.reason.startsWith('No picture next to “Ahmed Khan”'),
    `${spots[0]?.reason} / ${spots[1]?.reason}`);

  await ui.waitForFunction(() => document.querySelectorAll('.placeholder .ph-status').length === 0, { timeout: 120000 }).catch(() => {});
  await ui.click('.placeholder:nth-child(1) [data-style="photo"]');
  await ui.waitForFunction(() => document.querySelectorAll('.placeholder .ph-status').length === 0 && document.querySelector('.placeholder .thumb img'), { timeout: 60000 }).catch(() => {});
  const avatarPicks = await ui.$$eval('.placeholder', (els) => els.slice(0, 3).map((el) => [...el.querySelectorAll('.thumb')].findIndex((t) => t.getAttribute('aria-pressed') === 'true')));
  check('avatars that search for the same thing start on different photos', same(avatarPicks, [0, 1, 2]), avatarPicks.join(', '));
  check('the place buttons say what they do', same(await ui.$$eval('.placeholder [data-action="ph-place"]', (els) => els.slice(0, 3).map((el) => el.textContent)), ['Add avatar', 'Add avatar', 'Place avatar']));
  await ui.click('.placeholder:nth-child(3) [data-style="initials"]');
  const initialsShown = await ui.$$eval('.placeholder', (els) => els.slice(0, 3).map((el) => el.querySelector('.thumb svg text')?.textContent));
  check('initials avatars use each person\'s initials', same(initialsShown, ['WW', 'AK', 'JC']), initialsShown.join(', '));
  await ui.click('.placeholder:nth-child(1) [data-style="faces"]');
  const drawn = await ui.$$eval('.placeholder', (els) => els.slice(0, 3).map((el) => el.querySelectorAll('.thumb svg').length));
  check('drawn avatars: eight to pick from, made in the plugin', same(drawn, [8, 8, 8]), drawn.join(', '));
  await shot('17-missing-pictures');
  await ui.evaluate((theme) => Object.entries(theme).forEach(([name, value]) => document.documentElement.style.setProperty(name, value)), DARK_THEME);
  await shot('17-missing-pictures-dark');
  await ui.evaluate((theme) => Object.keys(theme).forEach((name) => document.documentElement.style.removeProperty(name)), DARK_THEME);

  const stepsBefore = await page.evaluate(() => mock.log.commitUndo);
  check('one button places them all', (await text('#footer .btn')) === 'Place all 9 images', await text('#footer .btn'));
  await ui.click('#footer .btn');
  await ui.waitForFunction(() => document.querySelectorAll('.ph-placed').length === 9, { timeout: 90000 }).catch(() => {});
  const result = await page.evaluate(() => {
    const fill = (node) => (node.fills[0] ? node.fills[0].type : '');
    const describe = (node) => `${node.name}:${node.type}:${node.width}:${fill(node)}`;
    const comments = mock.byName('Comments').children;
    const chip = mock.byName('Profile chip').children[0];
    const iconBox = mock.byName('Frame 31');
    return {
      comment: comments[2].children.map(describe),
      untouched: comments[0].children[0].fills[0].imageHash,
      byline: mock.byName('Byline').children.map(describe),
      product: mock.byName('Products').children[2].children.map((node) => `${node.name}:${fill(node)}`),
      initials: [fill(chip), chip.children[0].visible],
      icon: [fill(iconBox), iconBox.children[0].visible],
      others: ['Ellipse 9', 'Rectangle 20'].map((name) => fill(mock.byName(name))),
      chat: mock.byName('Chat').children.map((row) => describe(row.children[0])),
      notify: mock.log.notify.at(-1),
      steps: mock.log.commitUndo,
    };
  });
  check('the comment gets a copy of the other comments\' avatar, in the same place', same(result.comment, ['Avatar:ELLIPSE:40:IMAGE', 'Content:FRAME:280:']), result.comment.join(', '));
  check('the other comments keep their pictures', result.untouched === 'abc', result.untouched);
  check('the byline gets a new round avatar at its start', same(result.byline, ['Avatar:ELLIPSE:40:IMAGE', 'Author:FRAME:200:']), result.byline.join(', '));
  check('the product card gets a copy of the others\' photo, at the top', same(result.product, ['Image:IMAGE', 'Title:', 'Price:']), result.product.join(', '));
  check('initials and placeholder icons are hidden under the picture', same(result.initials, ['IMAGE', false]) && same(result.icon, ['IMAGE', false]), JSON.stringify([result.initials, result.icon]));
  check('the category bubble and the team photo are filled', same(result.others, ['IMAGE', 'IMAGE']), result.others.join(', '));
  check('in a short chat, each message gets its own avatar', same(result.chat, ['Avatar:ELLIPSE:40:IMAGE', 'Avatar:ELLIPSE:40:IMAGE']), result.chat.join(', '));
  check('placing them all is one undo step', result.steps === stepsBefore + 1 && result.notify === 'Placed 9 images', `${result.steps - stepsBefore} steps, "${result.notify}"`);
  await shot('17-placed');
  await ui.click('#find-placeholders');
  const nothingMissing = await waitForText('#image-results .state-title', 'No empty placeholders', 10000);
  check('looking again: nothing is missing a picture now', nothingMissing === 'No empty placeholders', nothingMissing);

  // ---- 18. Unsplash: needs a key, leaves out paid Unsplash+ photos, credits the photographer, reports the download.

  await ui.click('[data-tab="settings"]');
  await ui.click('input[value="unsplash"]');
  check('choosing Unsplash shows the key field', await ui.$eval('#unsplash-key-field', (el) => !el.hidden));
  await ui.click('[data-tab="images"]');
  await select(['Travel']);
  await ui.click('#find-placeholders');
  const noKey = await waitForText('#image-results .state-text', /^Add your Unsplash access key/, 5000);
  check('Unsplash without a key: says to add one', noKey === 'Add your Unsplash access key in Settings, or switch to the free Openverse.', noKey);

  // A stand-in for Unsplash: two free photos and three paid Unsplash+ ones.
  const jpeg = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 40;
    const context = canvas.getContext('2d');
    context.fillStyle = '#c0392b';
    context.fillRect(0, 0, 64, 40);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  }), 'base64');
  const photo = (id, extra = {}) => ({
    id,
    alt_description: `photo ${id}`,
    urls: { raw: `https://images.unsplash.com/photo-${id}?ixid=abc123`, small: `https://images.unsplash.com/photo-${id}?ixid=abc123&w=400` },
    links: { html: `https://unsplash.com/photos/${id}`, download_location: `https://api.unsplash.com/photos/${id}/download?ixid=abc123` },
    user: { name: 'Ann Lee', links: { html: 'https://unsplash.com/@annlee' } },
    ...extra,
  });
  const paidUrls = { raw: 'https://plus.unsplash.com/premium_photo-1?ixid=abc123', small: 'https://plus.unsplash.com/premium_photo-1?w=400' };
  const fixture = { total: 5, results: [photo('free1'), photo('paid1', { premium: true }), photo('paid2', { plus: true }), photo('paid3', { urls: paidUrls }), photo('free2')] };
  const requested = [];
  const unsplashStandIn = (request) => {
    const url = new URL(request.url());
    if (!url.hostname.endsWith('unsplash.com')) return request.continue();
    requested.push(url);
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (url.hostname !== 'api.unsplash.com') return request.respond({ status: 200, contentType: 'image/jpeg', headers, body: jpeg });
    const body = url.pathname === '/search/photos' ? fixture : { url: 'https://images.unsplash.com/photo-free1' };
    return request.respond({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(body) });
  };
  await page.setRequestInterception(true);
  page.on('request', unsplashStandIn);
  await ui.click('[data-tab="settings"]');
  await ui.type('input[data-setting="unsplashKey"]', 'test-key');
  await ui.click('[data-tab="images"]');
  await ui.click('#find-placeholders');
  await ui.waitForSelector('.placeholder .thumb img', { timeout: 15000 }).catch(() => {});
  const search = requested.find((url) => url.pathname === '/search/photos');
  check('Unsplash: searches with the key, the words and the shape',
    search?.searchParams.get('client_id') === 'test-key' && search.searchParams.get('query') === 'kyoto autumn'
    && search.searchParams.get('orientation') === 'landscape' && search.searchParams.get('content_filter') === 'high', search?.href);
  const unsplashThumbs = await ui.$$eval('.placeholder .thumb img', (imgs) => imgs.map((img) => img.getAttribute('src')));
  check('Unsplash: paid Unsplash+ photos are left out', unsplashThumbs.length === 2 && unsplashThumbs.every((src) => src.includes('photo-free')), unsplashThumbs.join(', '));
  check('Unsplash: credits the photographer', (await text('.placeholder .ph-credit')) === 'Photo by Ann Lee on Unsplash', await text('.placeholder .ph-credit'));
  await shot('18-unsplash');
  await ui.click('.placeholder [data-action="ph-place"]');
  await ui.waitForSelector('.placeholder .ph-placed', { timeout: 15000 }).catch(() => {});
  await sleep(300); // the download is reported in the background
  const download = requested.find((url) => url.hostname === 'images.unsplash.com' && url.searchParams.get('fit') === 'crop');
  check('Unsplash: downloads the photo cropped to the placeholder, keeping its ixid',
    download?.searchParams.get('w') === '750' && download.searchParams.get('h') === '440' && download.searchParams.get('ixid') === 'abc123', download?.href);
  const report = requested.find((url) => url.pathname === '/photos/free1/download');
  check('Unsplash: reports the download, as Unsplash asks', report?.searchParams.get('client_id') === 'test-key' && report.searchParams.get('ixid') === 'abc123', report?.href);
  const travelHero = await page.evaluate(() => mock.byName('Rectangle 40').fills[0]?.type);
  check('Unsplash: the photo is placed', travelHero === 'IMAGE', travelHero);
  page.off('request', unsplashStandIn);
  await page.setRequestInterception(false);

  check('no errors in the browser', problems.length === 0, problems.join('\n        '));
}
