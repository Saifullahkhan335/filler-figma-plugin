// Fix Spellings — main thread.
//
// This file runs in Figma's plugin sandbox: it can read and edit the document but cannot reach the network.
// The UI (ui.html) talks to LanguageTool and Google Translate, and asks this file to collect text and apply
// changes through a small request/response protocol:
//   UI → main:  { type: 'call', id, method, params }
//   main → UI:  { type: 'result', id, result }  or  { type: 'result', id, error }
// The main thread also pushes { type: 'selection', selection } whenever the selection changes.

const SETTINGS_KEY = 'settings';
const SIZE_KEY = 'window-size';
const DEFAULT_SIZE = { width: 380, height: 640 };
const COPY_GAP = 200; // space between the original screens and their translated copies

const LOREM = /\blorem ipsum\b|\bdolor sit amet\b/i;
const LINE_BREAK = /(\r\n|[\n\r\u2028\u2029])/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

// Text is translated one style run at a time, so bold words, links and colours keep their look.
const STYLE_FIELDS: Array<keyof Omit<StyledTextSegment, 'characters' | 'start' | 'end'>> = [
  'fontName',
  'fontSize',
  'fills',
  'textDecoration',
  'textCase',
  'letterSpacing',
  'lineHeight',
  'hyperlink',
  'textStyleId',
  'fillStyleId',
  'listOptions',
  'indentation',
];

const KIND_LABELS: Partial<Record<NodeType, string>> = {
  FRAME: 'Frame',
  SECTION: 'Section',
  COMPONENT: 'Component',
  COMPONENT_SET: 'Component set',
  INSTANCE: 'Instance',
  GROUP: 'Group',
  TEXT: 'Text layer',
};
const SCREEN_TYPES: NodeType[] = ['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE'];

interface CallMessage {
  type: 'call';
  id: number;
  method: string;
  params: unknown;
}

interface CollectParams {
  purpose: 'spell' | 'translate';
  scope: 'selection' | 'page';
  rootIds?: string[]; // re-check the same layers as last time instead of the current selection
  skipHidden: boolean;
  skipLorem: boolean;
}

/** A stretch of one line of a text layer that has a single style. */
interface Run {
  start: number;
  end: number;
  text: string;
  style: number; // runs with the same number look the same
  line: number;
}

/** A range of a text layer to replace with its translation. */
interface Unit {
  start: number;
  end: number;
  text: string;
}

interface CollectedText {
  id: string;
  text: string;
  screen: string;
  runs?: Run[];
}

interface Fix {
  nodeId: string;
  offset: number;
  word: string;
  replacement: string;
}

interface FixResult extends Fix {
  ok: boolean;
  at: number; // where the word was actually found (it can move if the text was edited after the check)
  reason?: string;
}

interface TranslatedText {
  id: string;
  text: string;
  screen: string;
  units: Array<Unit & { translated: string }>;
}

interface ApplyTranslationsParams {
  items: TranslatedText[];
  duplicate: boolean;
  rootIds: string[];
  label: string;
}

void start();

async function start() {
  let size = DEFAULT_SIZE;
  try {
    const saved = await figma.clientStorage.getAsync(SIZE_KEY);
    if (isSize(saved)) size = saved;
  } catch {
    // Use the default size.
  }
  figma.showUI(__html__, { width: size.width, height: size.height, themeColors: true, title: 'Fix Spellings' });
  figma.ui.onmessage = onMessage;
  figma.on('selectionchange', postSelectionSoon);
  figma.on('currentpagechange', postSelectionSoon);
}

async function onMessage(msg: CallMessage) {
  if (!msg || msg.type !== 'call') return;
  try {
    const result = await handle(msg.method, msg.params);
    figma.ui.postMessage({ type: 'result', id: msg.id, result });
  } catch (error) {
    figma.ui.postMessage({ type: 'result', id: msg.id, error: errorMessage(error) });
  }
}

async function handle(method: string, params: unknown): Promise<unknown> {
  switch (method) {
    case 'init':
      return { settings: (await figma.clientStorage.getAsync(SETTINGS_KEY)) ?? null, selection: selectionInfo() };
    case 'saveSettings':
      return figma.clientStorage.setAsync(SETTINGS_KEY, params);
    case 'resize':
      return resizeWindow(params as { width: number; height: number; save: boolean });
    case 'collect':
      return collect(params as CollectParams);
    case 'focus':
      return focusNode((params as { nodeId: string }).nodeId);
    case 'applyFixes':
      return applyFixes((params as { fixes: Fix[] }).fixes);
    case 'applyTranslations':
      return applyTranslations(params as ApplyTranslationsParams);
  }
  throw new Error(`Unknown method "${method}"`);
}

// ---------------------------------------------------------------------------------------------- selection

let selectionTimer: number | undefined;

function postSelectionSoon() {
  if (selectionTimer !== undefined) clearTimeout(selectionTimer);
  selectionTimer = setTimeout(() => {
    selectionTimer = undefined;
    figma.ui.postMessage({ type: 'selection', selection: selectionInfo() });
  }, 120);
}

function selectionInfo() {
  const roots = selectedRoots();
  let texts = 0;
  for (const root of roots) texts += textNodesIn(root).length;
  return {
    count: roots.length,
    texts,
    name: roots.length === 1 ? roots[0].name : '',
    kind: roots.length === 1 ? (KIND_LABELS[roots[0].type] ?? 'Layer') : '',
    screens: roots.length > 0 && roots.every((root) => SCREEN_TYPES.includes(root.type)),
    page: figma.currentPage.name,
  };
}

/** The selected layers, minus any that sit inside another selected layer (so nothing is checked twice). */
function selectedRoots(): SceneNode[] {
  const selection = figma.currentPage.selection;
  const ids = new Set(selection.map((node) => node.id));
  return selection.filter((node) => {
    for (let parent = node.parent; parent && parent.type !== 'PAGE'; parent = parent.parent) {
      if (ids.has(parent.id)) return false;
    }
    return true;
  });
}

function textNodesIn(node: SceneNode): TextNode[] {
  if (node.type === 'TEXT') return [node];
  if ('findAllWithCriteria' in node) return node.findAllWithCriteria({ types: ['TEXT'] });
  return [];
}

/** The top-level frame ("screen") a layer belongs to. */
function screenOf(node: SceneNode): SceneNode {
  let screen = node;
  while (screen.parent && screen.parent.type !== 'PAGE' && screen.parent.type !== 'SECTION') {
    screen = screen.parent as SceneNode;
  }
  return screen;
}

/** Whether the layer, or a layer between it and `stopAt`, is hidden. */
function isHidden(node: SceneNode, stopAt: BaseNode): boolean {
  for (let current: BaseNode | null = node; current && current.id !== stopAt.id; current = current.parent) {
    if ('visible' in current && !current.visible) return true;
  }
  return false;
}

function isSceneNode(node: BaseNode | null): node is SceneNode {
  return !!node && node.type !== 'DOCUMENT' && node.type !== 'PAGE';
}

// ---------------------------------------------------------------------------------------------- collect

async function collect(params: CollectParams) {
  let roots: SceneNode[];
  if (params.rootIds) {
    const nodes = await Promise.all(params.rootIds.map((id) => figma.getNodeByIdAsync(id)));
    roots = nodes.filter(isSceneNode);
  } else {
    roots = params.scope === 'page' ? [...figma.currentPage.children] : selectedRoots();
  }

  const seen = new Set<string>();
  const screens = new Set<string>();
  const items: CollectedText[] = [];
  let hidden = 0;
  let lorem = 0;
  for (const root of roots) {
    // Layers the user picked are checked even when hidden; with the whole page, hidden screens are skipped too.
    const stopAt = params.scope === 'page' ? figma.currentPage : root;
    for (const node of textNodesIn(root)) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      const text = node.characters;
      if (!text.trim()) continue;
      if (params.skipHidden && isHidden(node, stopAt)) {
        hidden++;
        continue;
      }
      if (params.skipLorem && LOREM.test(text)) {
        lorem++;
        continue;
      }
      const screen = screenOf(node);
      screens.add(screen.id);
      const item: CollectedText = { id: node.id, text, screen: screen.name };
      if (params.purpose === 'translate') item.runs = styleRuns(node);
      items.push(item);
    }
  }
  return { rootIds: roots.map((root) => root.id), screenCount: screens.size, items, hidden, lorem };
}

/** Splits a text layer into lines, and each line into runs of one style (the UI decides what to translate). */
function styleRuns(node: TextNode): Run[] {
  const runs: Run[] = [];
  const styles: string[] = [];
  let line = 0;
  for (const { characters, start, end: _end, ...style } of node.getStyledTextSegments(STYLE_FIELDS)) {
    const key = JSON.stringify(style);
    if (!styles.includes(key)) styles.push(key);
    let position = start;
    characters.split(LINE_BREAK).forEach((part, i) => {
      if (i % 2) line++; // odd parts are the line breaks themselves
      else if (part) runs.push({ start: position, end: position + part.length, text: part, style: styles.indexOf(key), line });
      position += part.length;
    });
  }
  return runs;
}

// ---------------------------------------------------------------------------------------------- focus

async function focusNode(nodeId: string) {
  const node = await figma.getNodeByIdAsync(nodeId);
  if (!isSceneNode(node)) throw new Error('This layer no longer exists.');
  let page: BaseNode | null = node;
  while (page && page.type !== 'PAGE') page = page.parent;
  if (page && page.type === 'PAGE' && page.id !== figma.currentPage.id) await figma.setCurrentPageAsync(page);
  figma.currentPage.selection = [node];
  figma.viewport.scrollAndZoomIntoView([node]);
  if (figma.viewport.zoom > 2) figma.viewport.zoom = 2;
}

// ---------------------------------------------------------------------------------------------- spelling fixes

async function applyFixes(fixes: Fix[]): Promise<FixResult[]> {
  const byNode = new Map<string, Fix[]>();
  for (const fix of fixes) byNode.set(fix.nodeId, [...(byNode.get(fix.nodeId) ?? []), fix]);

  const results: FixResult[] = [];
  for (const [nodeId, nodeFixes] of byNode) {
    // Work from the end of the text so the offsets of the remaining fixes stay valid.
    nodeFixes.sort((a, b) => b.offset - a.offset);
    const node = await figma.getNodeByIdAsync(nodeId);
    const problem = node?.type === 'TEXT' ? await prepareForEditing(node) : 'This layer no longer exists';
    if (problem || node?.type !== 'TEXT') {
      for (const fix of nodeFixes) results.push({ ...fix, ok: false, at: fix.offset, reason: problem ?? undefined });
      continue;
    }
    for (const fix of nodeFixes) {
      const at = locateWord(node.characters, fix.word, fix.offset);
      if (at < 0) {
        results.push({ ...fix, ok: false, at: fix.offset, reason: 'The text was changed after the check' });
        continue;
      }
      try {
        editText(node, [{ start: at, end: at + fix.word.length, text: fix.replacement }]);
        results.push({ ...fix, ok: true, at });
      } catch (error) {
        results.push({ ...fix, ok: false, at, reason: errorMessage(error) });
      }
    }
  }

  const fixed = results.filter((result) => result.ok).length;
  if (fixed) {
    figma.commitUndo();
    figma.notify(`Fixed ${fixed} spelling ${fixed === 1 ? 'mistake' : 'mistakes'}`);
  }
  return results;
}

/** Finds `word` at `hint`, or else the whole-word occurrence closest to it. Returns -1 when it is gone. */
function locateWord(text: string, word: string, hint: number): number {
  if (text.slice(hint, hint + word.length) === word) return hint;
  let best = -1;
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
    const wholeWord = !WORD_CHAR.test(text[i - 1] ?? ' ') && !WORD_CHAR.test(text[i + word.length] ?? ' ');
    if (wholeWord && (best < 0 || Math.abs(i - hint) < Math.abs(best - hint))) best = i;
  }
  return best;
}

/**
 * Applies edits, sorted from the end of the text, keeping the style of each replaced range. If Figma refuses
 * because the text is bound to a component property, the property is set on the instance instead.
 */
function editText(node: TextNode, edits: Array<{ start: number; end: number; text: string }>) {
  const original = node.characters;
  try {
    for (const edit of edits) replaceRange(node, edit.start, edit.end, edit.text);
  } catch (error) {
    let text = original;
    for (const edit of edits) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    if (!setComponentProperty(node, text)) throw error;
  }
}

/** Sets the text through the component property it is bound to, on the instance that owns that property. */
function setComponentProperty(node: TextNode, text: string): boolean {
  const property = node.componentPropertyReferences?.characters;
  if (!property) return false;
  for (let parent = node.parent; parent && parent.type !== 'PAGE'; parent = parent.parent) {
    if (parent.type === 'INSTANCE' && property in parent.componentProperties) {
      parent.setProperties({ [property]: text });
      return true;
    }
  }
  return false;
}

/** Replaces a range of characters while keeping the style (font, colour, link…) of the text it replaces. */
function replaceRange(node: TextNode, start: number, end: number, text: string) {
  // Insert right after the old text, copying the style of its last character, then remove the old text.
  if (text) node.insertCharacters(end, text, 'BEFORE');
  node.deleteCharacters(start, end);
}

const loadedFonts = new Set<string>();

/** Loads the fonts a text layer uses. Returns why the layer can't be edited, or null when it can. */
async function prepareForEditing(node: TextNode): Promise<string | null> {
  if (node.hasMissingFont) return 'A font used in this layer is missing';
  try {
    for (const font of node.getRangeAllFontNames(0, node.characters.length)) {
      const key = `${font.family}\u0000${font.style}`;
      if (loadedFonts.has(key)) continue;
      await figma.loadFontAsync(font);
      loadedFonts.add(key);
    }
    return null;
  } catch (error) {
    return `Couldn't load the font (${errorMessage(error)})`;
  }
}

// ---------------------------------------------------------------------------------------------- translation

async function applyTranslations(params: ApplyTranslationsParams) {
  const copy = params.duplicate ? await duplicateRoots(params.rootIds, params.label) : null;

  let changed = 0;
  const skipped: Array<{ screen: string; reason: string }> = [];
  for (const item of params.items) {
    const node = copy ? (copy.targets.get(item.id) ?? null) : await figma.getNodeByIdAsync(item.id);
    if (node?.type !== 'TEXT') {
      skipped.push({ screen: item.screen, reason: 'The layer no longer exists' });
      continue;
    }
    if (node.characters !== item.text) {
      skipped.push({ screen: item.screen, reason: 'The text was changed while translating' });
      continue;
    }
    const problem = await prepareForEditing(node);
    if (problem) {
      skipped.push({ screen: item.screen, reason: problem });
      continue;
    }
    // A translation can be empty on purpose, e.g. a space that the new language doesn't use.
    const units = item.units.filter((unit) => typeof unit.translated === 'string' && unit.translated !== unit.text);
    try {
      // From the end of the text, so earlier offsets stay valid.
      const edits = units.sort((a, b) => b.start - a.start).map((unit) => ({ start: unit.start, end: unit.end, text: unit.translated }));
      editText(node, edits);
      if (units.length) changed++;
    } catch (error) {
      skipped.push({ screen: item.screen, reason: errorMessage(error) });
    }
  }

  figma.commitUndo();
  if (copy && copy.copies.length) {
    figma.currentPage.selection = copy.copies;
    figma.viewport.scrollAndZoomIntoView(copy.copies);
  }
  return { changed, skipped, copies: copy ? copy.copies.length : 0 };
}

/** Duplicates the screens below the originals and maps each original text layer to its copy. */
async function duplicateRoots(rootIds: string[], label: string) {
  const nodes = await Promise.all(rootIds.map((id) => figma.getNodeByIdAsync(id)));
  const roots = nodes.filter(isSceneNode);
  const shift = heightOf(roots) + COPY_GAP;
  const targets = new Map<string, TextNode>();
  const copies: SceneNode[] = [];
  for (const root of roots) {
    const copy = root.clone();
    placeBelow(root, copy, shift);
    copy.name = `${root.name} — ${label}`;
    copies.push(copy);
    const originals = textNodesIn(root);
    const copied = textNodesIn(copy);
    if (originals.length === copied.length) originals.forEach((node, i) => targets.set(node.id, copied[i]));
  }
  return { targets, copies };
}

function placeBelow(original: SceneNode, copy: SceneNode, shift: number) {
  const parent = original.parent;
  if (parent) {
    try {
      parent.insertChild(parent.children.findIndex((child) => child.id === original.id) + 1, copy);
      if (!('layoutMode' in parent) || parent.layoutMode === 'NONE') {
        copy.x = original.x;
        copy.y = original.y + shift;
      }
      return;
    } catch {
      // The parent can't take new layers (e.g. it is inside an instance): keep the copy on the page.
    }
  }
  const [[, , x], [, , y]] = original.absoluteTransform;
  copy.x = x;
  copy.y = y + shift;
}

function heightOf(nodes: SceneNode[]): number {
  let top = Infinity;
  let bottom = -Infinity;
  for (const node of nodes) {
    const box = 'absoluteBoundingBox' in node ? node.absoluteBoundingBox : null;
    if (!box) continue;
    top = Math.min(top, box.y);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return bottom > top ? bottom - top : 0;
}

// ---------------------------------------------------------------------------------------------- misc

async function resizeWindow(size: { width: number; height: number; save: boolean }) {
  const width = Math.round(Math.min(Math.max(size.width, 320), 900));
  const height = Math.round(Math.min(Math.max(size.height, 420), 1200));
  figma.ui.resize(width, height);
  if (size.save) await figma.clientStorage.setAsync(SIZE_KEY, { width, height });
}

function isSize(value: unknown): value is { width: number; height: number } {
  const size = value as { width?: unknown; height?: unknown } | null;
  return !!size && typeof size.width === 'number' && typeof size.height === 'number';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
