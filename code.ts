// Filler Figma Plugin — main thread.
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

interface FindPlaceholdersParams {
  scope: 'selection' | 'page';
  rootIds?: string[];
  skipHidden: boolean;
}

/** A text near a placeholder, which tells what the picture should show. */
interface NearbyText {
  text: string;
  size: number; // font size: headings say more than small print
  distance: number; // gap between the text and the placeholder, in pixels
}

/** Where to add a picture to a layer that lacks one. */
interface MissingPicture {
  why: 'siblings' | 'person'; // the similar layers next to it have one, or its text may be about a person
  name: string; // the picture's layer name ("Avatar"), which can say what it shows
  parentId: string;
  index: number;
  templateId?: string; // a sibling's picture to copy, or the component instance it is part of
  picturePath?: string[]; // layer names from that copy down to the layer to fill
  hideChildren?: boolean; // the copied picture is a placeholder: hide its icon or initials
  x?: number; // where the copy goes when the parent has no auto layout
  y?: number;
  size?: number; // the size of a new round avatar
}

interface Placeholder {
  id: string; // the layer to fill or, for a missing picture, the layer that lacks it
  name: string;
  screen: string;
  width: number;
  height: number;
  round: boolean;
  nearby: NearbyText[];
  title: string; // the screen's biggest text, for when nothing is nearby
  hide: string[]; // layers to hide once it has a picture: a placeholder icon, initials
  initials?: string; // the letters in a circle that stands in for a profile picture
  missing?: MissingPicture;
}

interface ImageToPlace {
  nodeId: string;
  bytes: Uint8Array;
  hide?: string[];
  add?: MissingPicture; // add a picture layer here instead of filling `nodeId`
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
  figma.showUI(__html__, { width: size.width, height: size.height, themeColors: true, title: 'Filler Figma Plugin' });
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
    case 'findPlaceholders':
      return findPlaceholders(params as FindPlaceholdersParams);
    case 'placeImages':
      return placeImages((params as { images: ImageToPlace[] }).images);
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

/** The layers to work on: the given ones, the selection, or every top-level layer on the page. */
async function resolveRoots(scope: 'selection' | 'page', rootIds?: string[]): Promise<SceneNode[]> {
  if (rootIds) {
    const nodes = await Promise.all(rootIds.map((id) => figma.getNodeByIdAsync(id)));
    return nodes.filter(isSceneNode);
  }
  return scope === 'page' ? [...figma.currentPage.children] : selectedRoots();
}

async function collect(params: CollectParams) {
  const roots = await resolveRoots(params.scope, params.rootIds);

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

// ---------------------------------------------------------------------------------------------- image placeholders

// A layer named like one of these is meant to hold a picture ("Hero image", "imgCover", "Avatar/Large"…).
const IMAGE_NAME = /\b(images?|imgs?|photos?|pictures?|pics?|avatars?|thumbnails?|thumbs?|covers?|banners?|hero|placeholders?|media|illustrations?|artwork|gallery|headshots?|portraits?)\b/i;
const DEFAULT_SHAPE_NAME = /^(rectangle|ellipse|frame|polygon)( \d+)?$/i;
const INITIALS = /^\p{L}{1,3}$/u; // "JC" on a coloured circle stands in for a profile picture
const FILLABLE_TYPES: NodeType[] = ['RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'FRAME', 'COMPONENT', 'INSTANCE'];
const LIST_ITEM_TYPES: NodeType[] = ['FRAME', 'COMPONENT', 'INSTANCE', 'GROUP', 'RECTANGLE', 'ELLIPSE'];
const MIN_PLACEHOLDER = 32; // smaller boxes are icons, dots and dividers…
const MIN_AVATAR = 24; // …but a round one can be a small avatar
const MAX_AVATAR = 160;
const MIN_ICON_PLACEHOLDER = 64; // a smaller grey box with an icon in it is an icon button
const MAX_ENTRY_TEXTS = 6; // a comment, a list row or a card has a few texts; a whole section has more
const MAX_NEARBY = 6;

type Box = { x: number; y: number; width: number; height: number };
type Fillable = SceneNode & MinimalFillsMixin;

/** A place for a picture: an empty placeholder to fill, or a layer that lacks the picture it should have. */
interface Spot {
  node: SceneNode;
  hide: SceneNode[];
  width: number;
  height: number;
  round: boolean;
  initials?: string;
  textsIn?: SceneNode; // where the texts about the picture are, when it isn't the nearest group with text
  missing?: MissingPicture;
}

/** One search for places for pictures. */
interface Scan {
  skipHidden: boolean;
  spots: Spot[];
  covered: Set<string>; // layers that already get one missing picture
  textCounts: Map<string, number>;
  screenTexts: Map<string, TextNode[]>;
}

/**
 * Finds where pictures should go:
 * - empty placeholders: layers named like an image ("Hero image", "Avatar") with nothing in them, plain grey boxes
 *   with a default name ("Rectangle 12") or holding only a placeholder icon, and circles with initials;
 * - missing pictures: in a list of similar layers (comments, cards), the ones without the picture the others have,
 *   and rows of text in auto layout with no picture, which the UI keeps if their text is about a person.
 * For each one it returns the texts around it, so the UI can tell what the picture should show.
 */
async function findPlaceholders(params: FindPlaceholdersParams) {
  const roots = await resolveRoots(params.scope, params.rootIds);
  const scan: Scan = { skipHidden: params.skipHidden, spots: [], covered: new Set(), textCounts: new Map(), screenTexts: new Map() };
  for (const root of roots) visitForSpots(root, scan, true);

  const screens: string[] = [];
  const found = scan.spots.map((spot) => {
    const screen = screenOf(spot.node);
    if (!screens.includes(screen.id)) screens.push(screen.id);
    const box = boxOf(spot.node);
    const placeholder: Placeholder = {
      id: spot.node.id,
      name: spot.node.name,
      screen: screen.name,
      width: Math.round(spot.width),
      height: Math.round(spot.height),
      round: spot.round,
      nearby: nearbyTexts(spot, scan.skipHidden),
      title: screen.id === spot.node.id ? '' : screenTitle(screen),
      hide: spot.hide.map((node) => node.id),
      initials: spot.initials,
      missing: spot.missing,
    };
    return { placeholder, order: [screens.indexOf(screen.id), box ? box.y : 0, box ? box.x : 0] };
  });
  // In reading order: screen by screen, then top to bottom and left to right.
  found.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || a.order[2] - b.order[2]);
  return { rootIds: roots.map((root) => root.id), screenCount: screens.length, placeholders: found.map((f) => f.placeholder) };
}

function visitForSpots(node: SceneNode, scan: Scan, isRoot: boolean) {
  if (scan.skipHidden && !isRoot && !node.visible) return;
  const isScreen = screenOf(node).id === node.id && 'children' in node;
  if (!isScreen) {
    const spot = placeholderAt(node, scan);
    if (spot) {
      scan.spots.push(spot);
      return;
    }
    const row = personRow(node, scan);
    if (row) scan.spots.push(row);
  }
  if ('children' in node) {
    scan.spots.push(...missingInList(node, scan));
    for (const child of node.children) visitForSpots(child, scan, false);
  }
}

/** The empty placeholder `node` is, if it is one. */
function placeholderAt(node: SceneNode, scan: Scan): Spot | null {
  if (node.type === 'GROUP') return initialsGroup(node);
  if (!FILLABLE_TYPES.includes(node.type) || !isFillable(node)) return null;
  if (node.fills === figma.mixed || hasPicture(node.fills)) return null;
  const round = isRound(node);
  const min = round ? MIN_AVATAR : MIN_PLACEHOLDER;
  if (node.width < min || node.height < min) return null;
  const children = 'children' in node ? [...node.children] : [];
  const spot = (hide: SceneNode[]): Spot => ({ node, hide, width: node.width, height: node.height, round });
  // A circle with initials stands in for a profile picture (the UI checks that they are someone's initials).
  if (round && isSquarish(node) && node.width <= MAX_AVATAR && isInitials(children)) return { ...spot(children), initials: initialsIn(children) };
  // Named like an image: may hold a placeholder icon, but no text or picture. One holding several image-sized
  // shapes is a gallery, and those shapes are the placeholders.
  if (IMAGE_NAME.test(layerWords(node.name))) {
    const shapes = children.filter((child) => FILLABLE_TYPES.includes(child.type) && child.width >= MIN_PLACEHOLDER && child.height >= MIN_PLACEHOLDER);
    return shapes.length < 2 && !children.some(hasContent) ? spot(children) : null;
  }
  // Otherwise a plain grey box with a default name, that may hold a placeholder icon but nothing else…
  if (!DEFAULT_SHAPE_NAME.test(node.name.trim()) || !isGreyFill(node.fills)) return null;
  if (children.length) return isIconPlaceholder(node, children) ? spot(children) : null;
  // …and isn't stretched thin like a divider or bar, a background, or under text (a card or button background).
  if (Math.max(node.width, node.height) / Math.min(node.width, node.height) > 4) return null;
  const screen = screenOf(node);
  if (screen.id !== node.id && node.width * node.height > 0.6 * screen.width * screen.height) return null;
  return hasTextOnTop(node, screen, scan) ? null : spot([]);
}

/** A group of a circle and initials, standing in for a profile picture. */
function initialsGroup(group: GroupNode): Spot | null {
  const texts = group.children.filter((child) => child.type === 'TEXT');
  const shapes = group.children.filter((child) => child.type !== 'TEXT');
  if (shapes.length !== 1 || !isInitials(texts)) return null;
  const circle = shapes[0];
  if (!isFillable(circle) || circle.fills === figma.mixed || hasPicture(circle.fills)) return null;
  if (!isRound(circle) || !isSquarish(circle) || circle.width < MIN_AVATAR || circle.width > MAX_AVATAR) return null;
  return { node: circle, hide: texts, width: circle.width, height: circle.height, round: true, initials: initialsIn(texts) };
}

function isInitials(layers: readonly SceneNode[]): boolean {
  return INITIALS.test(initialsIn(layers));
}

function initialsIn(layers: readonly SceneNode[]): string {
  return layers.length === 1 && layers[0].type === 'TEXT' ? layers[0].characters.replace(/[\s.]/g, '') : '';
}

/** A big enough grey box with only a small icon in it: the usual "a picture goes here" placeholder. */
function isIconPlaceholder(node: SceneNode, children: readonly SceneNode[]): boolean {
  if (Math.min(node.width, node.height) < MIN_ICON_PLACEHOLDER || children.some(hasContent)) return false;
  const box = boxOf(node);
  const icons = children.map(boxOf);
  if (!box || !icons.every((icon): icon is Box => !!icon)) return false;
  const width = Math.max(...icons.map((icon) => icon.x + icon.width)) - Math.min(...icons.map((icon) => icon.x));
  const height = Math.max(...icons.map((icon) => icon.y + icon.height)) - Math.min(...icons.map((icon) => icon.y));
  return width <= 0.4 * box.width && height <= 0.4 * box.height;
}

/** "heroImage", "hero-image" and "Hero/Image" all read as "hero image". */
function layerWords(name: string): string {
  return name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/[_\-/.]+/g, ' ');
}

function hasPicture(fills: readonly Paint[]): boolean {
  return fills.some((fill) => fill.visible !== false && (fill.type === 'IMAGE' || fill.type === 'VIDEO'));
}

function hasContent(node: SceneNode): boolean {
  if (node.type === 'TEXT') return true;
  if (isFillable(node) && node.fills !== figma.mixed && hasPicture(node.fills)) return true;
  return 'children' in node && node.children.some(hasContent);
}

/** One visible solid fill, grey (not coloured), and neither white nor black. */
function isGreyFill(fills: readonly Paint[]): boolean {
  const visible = fills.filter((fill) => fill.visible !== false && fill.opacity !== 0);
  if (visible.length !== 1 || visible[0].type !== 'SOLID') return false;
  const { r, g, b } = visible[0].color;
  const lightness = (r + g + b) / 3;
  return Math.max(r, g, b) - Math.min(r, g, b) < 0.08 && lightness > 0.1 && lightness < 0.97;
}

function hasTextOnTop(node: SceneNode, screen: SceneNode, scan: Scan): boolean {
  const box = boxOf(node);
  if (!box) return false;
  let texts = scan.screenTexts.get(screen.id);
  if (!texts) {
    texts = textNodesIn(screen);
    scan.screenTexts.set(screen.id, texts);
  }
  return texts.some((text) => {
    const t = boxOf(text);
    if (!t || !text.characters.trim()) return false;
    const x = t.x + t.width / 2;
    const y = t.y + t.height / 2;
    return x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height;
  });
}

function isRound(node: SceneNode): boolean {
  if (node.type === 'ELLIPSE') return true;
  const radius = 'cornerRadius' in node && typeof node.cornerRadius === 'number' ? node.cornerRadius : 0;
  return radius > 0 && radius >= Math.min(node.width, node.height) / 2 - 1;
}

function isSquarish(node: { width: number; height: number }): boolean {
  return Math.abs(node.width - node.height) <= 0.15 * Math.max(node.width, node.height);
}

/** The first picture in a layer: a layer filled with an image, or an empty placeholder for one. */
function pictureIn(node: SceneNode, scan: Scan): { node: SceneNode; empty: boolean } | null {
  if (scan.skipHidden && !node.visible) return null;
  if (isFillable(node) && node.fills !== figma.mixed && hasPicture(node.fills) && Math.min(node.width, node.height) >= MIN_AVATAR) {
    return { node, empty: false };
  }
  const spot = placeholderAt(node, scan);
  if (spot) return { node: spot.node, empty: true };
  if ('children' in node) {
    for (const child of node.children) {
      const picture = pictureIn(child, scan);
      if (picture) return picture;
    }
  }
  return null;
}

/**
 * In a list of similar layers (comments, cards, rows), finds the ones that lack the picture most of the others have,
 * and where it would go: where it is in the others.
 */
function missingInList(parent: SceneNode & ChildrenMixin, scan: Scan): Spot[] {
  if (parent.type === 'INSTANCE' || parent.type === 'COMPONENT_SET' || isInside(parent, ['INSTANCE', 'COMPONENT', 'COMPONENT_SET'])) return [];
  const items = parent.children.filter((child) =>
    LIST_ITEM_TYPES.includes(child.type) && !(scan.skipHidden && !child.visible) && screenOf(child).id !== child.id);
  const groups: SceneNode[][] = [];
  for (const item of items) {
    const group = groups.find((g) => similarItems(g[0], item, scan));
    if (group) group.push(item);
    else groups.push([item]);
  }
  const spots: Spot[] = [];
  for (const group of groups) {
    if (group.length < 2) continue;
    const pictures = group.map((item) => pictureIn(item, scan));
    const have = pictures.filter(Boolean).length;
    if (!have || have < group.length - have) continue;
    const model = pictures.findIndex(Boolean);
    group.forEach((item, i) => {
      const spot = pictures[i] ? null : spotLike(item, group[model], pictures[model]!);
      if (spot) {
        spots.push(spot);
        scan.covered.add(item.id);
      }
    });
  }
  return spots;
}

/** Whether two layers look like items of one list: same kind, name, layout and number of texts, and as wide or tall. */
function similarItems(a: SceneNode, b: SceneNode, scan: Scan): boolean {
  const baseName = (node: SceneNode) => node.name.trim().replace(/[\s_-]*\d+$/, '').toLowerCase();
  const layout = (node: SceneNode) => ('layoutMode' in node ? node.layoutMode : 'NONE');
  return a.type === b.type && baseName(a) === baseName(b) && layout(a) === layout(b) && textCount(a, scan) === textCount(b, scan)
    && (Math.abs(a.width - b.width) <= 2 || Math.abs(a.height - b.height) <= 2);
}

/** Where `model`'s picture would go in `item`, a similar layer that lacks it, if there is room for it. */
function spotLike(item: SceneNode, model: SceneNode, picture: { node: SceneNode; empty: boolean }): Spot | null {
  if (picture.node.id === model.id) {
    // The items are the pictures, as in a grid of photos with an empty cell: fill the empty one.
    if (!isFillable(item) || ('children' in item && item.children.length)) return null;
    return { node: item, hide: [], width: item.width, height: item.height, round: isRound(item) };
  }
  if (item.type !== 'FRAME' || !('children' in model)) return null;
  // Copy the picture, or the component instance it is part of.
  let template: SceneNode = picture.node;
  for (let parent = template.parent; parent && parent.id !== model.id; parent = parent.parent) {
    if (parent.type === 'INSTANCE') template = parent;
  }
  const holder = template.parent;
  if (!holder || !('children' in holder)) return null;
  // The item has to be the model without its picture: the same layers, by name, in the same order.
  const branch = model.children.find((child) => child.id === template.id || isInsideOf(template, child));
  const rest = model.children.filter((child) => child.id !== branch?.id);
  if (!sameNames(item.children, model.children) && !sameNames(item.children, rest)) return null;
  const target = followNames(item, namesBetween(model, holder));
  if (!target || target.type !== 'FRAME') return null;
  const missing: MissingPicture = {
    why: 'siblings',
    name: picture.node.name,
    parentId: target.id,
    index: Math.min(holder.children.findIndex((child) => child.id === template.id), target.children.length),
    templateId: template.id,
    picturePath: namesBetween(template, picture.node),
    hideChildren: picture.empty,
  };
  if (target.layoutMode === 'NONE') {
    // Without auto layout the copy goes where the picture is in the model, if nothing else is there.
    if (holder.type === 'GROUP') return null; // a group's layers are placed in the frame around it
    const at = { x: template.x, y: template.y, width: template.width, height: template.height };
    if (target.children.some((child) => child.visible && overlaps(child, at) && !covers(child, at))) return null;
    missing.x = template.x;
    missing.y = template.y;
  }
  const { width, height } = picture.node;
  return { node: item, hide: [], width, height, round: isRound(picture.node), textsIn: item, missing };
}

/**
 * A row of text in auto layout with no picture in or around it, such as a comment or a byline. If its text is about
 * a person (the UI checks), an avatar can go at the start of the row.
 */
function personRow(node: SceneNode, scan: Scan): Spot | null {
  if (node.type !== 'FRAME' || node.layoutMode !== 'HORIZONTAL' || isInside(node, ['INSTANCE', 'COMPONENT', 'COMPONENT_SET'])) return null;
  // The entry the row is part of: the biggest layer around it with a few texts (a comment, a card), below the screen,
  // and no bigger than one item of a list (a list of two short comments has few texts too).
  const screen = screenOf(node);
  let entry: SceneNode = node;
  while (isSceneNode(entry.parent) && entry.parent.id !== screen.id && entry.parent.type !== 'SECTION'
    && textCount(entry.parent, scan) <= MAX_ENTRY_TEXTS && !hasSimilarSibling(entry, scan)) {
    entry = entry.parent;
  }
  // Only the outermost row of the entry, and only if the entry doesn't get a picture already.
  for (let layer: BaseNode | null = node; layer && layer.id !== entry.parent?.id; layer = layer.parent) {
    if (scan.covered.has(layer.id) || (layer.id !== node.id && isRow(layer))) return null;
  }
  const texts = textCount(entry, scan);
  if (texts < 2 || texts > MAX_ENTRY_TEXTS || pictureIn(entry, scan)) return null;
  scan.covered.add(entry.id);
  const size = Math.round(Math.min(48, Math.max(32, node.height - (node.paddingTop || 0) - (node.paddingBottom || 0))));
  return { node, hide: [], width: size, height: size, round: true, textsIn: entry, missing: { why: 'person', name: 'Avatar', parentId: node.id, index: 0, size } };
}

function hasSimilarSibling(node: SceneNode, scan: Scan): boolean {
  return !!node.parent && node.parent.children.some((sibling) => sibling.id !== node.id && similarItems(sibling, node, scan));
}

function isRow(node: BaseNode): boolean {
  return node.type === 'FRAME' && node.layoutMode === 'HORIZONTAL';
}

function textCount(node: SceneNode, scan: Scan): number {
  let n = scan.textCounts.get(node.id);
  if (n === undefined) {
    n = textNodesIn(node).filter((text) => text.characters.trim() && !(scan.skipHidden && isHidden(text, node))).length;
    scan.textCounts.set(node.id, n);
  }
  return n;
}

/** Whether a layer is inside a layer of one of these types. Layers can't be added inside an instance. */
function isInside(node: BaseNode, types: NodeType[]): boolean {
  for (let parent = node.parent; parent && parent.type !== 'PAGE'; parent = parent.parent) {
    if (types.includes(parent.type)) return true;
  }
  return false;
}

function isInsideOf(node: BaseNode, ancestor: BaseNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.id === ancestor.id) return true;
  }
  return false;
}

function sameNames(a: readonly SceneNode[], b: readonly SceneNode[]): boolean {
  return a.length === b.length && a.every((node, i) => node.name === b[i].name);
}

/** The names of the layers from below `ancestor` down to `node`. */
function namesBetween(ancestor: BaseNode, node: BaseNode): string[] {
  const names: string[] = [];
  for (let layer: BaseNode | null = node; layer && layer.id !== ancestor.id; layer = layer.parent) names.unshift(layer.name);
  return names;
}

function followNames(node: BaseNode, names: string[]): BaseNode | null {
  let layer: BaseNode | null = node;
  for (const name of names) layer = layer && 'children' in layer ? (layer.children.find((child) => child.name === name) ?? null) : null;
  return layer;
}

function overlaps(node: SceneNode, box: Box): boolean {
  return node.x < box.x + box.width && box.x < node.x + node.width && node.y < box.y + box.height && box.y < node.y + node.height;
}

function covers(node: SceneNode, box: Box): boolean {
  return node.x <= box.x && node.y <= box.y && node.x + node.width >= box.x + box.width && node.y + node.height >= box.y + box.height;
}

/**
 * The texts that describe a picture, closest first: those in the entry it belongs to, or else those in the smallest
 * group around it that has any text (the card it is in, or else the screen).
 */
function nearbyTexts(spot: Spot, skipHidden: boolean): NearbyText[] {
  const box = boxOf(spot.node);
  if (!box) return [];
  const hidden = new Set(spot.hide.map((node) => node.id)); // initials
  const textsIn = (container: SceneNode) => textNodesIn(container)
    .filter((text) => text.characters.trim() && !hidden.has(text.id) && !(skipHidden && isHidden(text, container)));
  let texts: TextNode[] = [];
  if (spot.textsIn) texts = textsIn(spot.textsIn);
  else {
    for (let container = spot.node.parent; isSceneNode(container); container = container.parent) {
      if (container.type === 'SECTION') break;
      texts = textsIn(container);
      if (texts.length || screenOf(container).id === container.id) break;
    }
  }
  return texts
    .map((text) => ({ text: text.characters.trim().slice(0, 200), size: fontSizeOf(text), distance: Math.round(gap(box, boxOf(text))) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_NEARBY);
}

/** The screen's biggest short text, which is usually its title. */
function screenTitle(screen: SceneNode): string {
  let best = '';
  let bestSize = 0;
  for (const text of textNodesIn(screen).slice(0, 300)) {
    const value = text.characters.trim();
    const size = fontSizeOf(text);
    if (value && value.length <= 80 && size > bestSize) {
      best = value;
      bestSize = size;
    }
  }
  return best;
}

function fontSizeOf(text: TextNode): number {
  if (typeof text.fontSize === 'number') return text.fontSize;
  const sizes = text.getStyledTextSegments(['fontSize']).map((segment) => segment.fontSize);
  return Math.max(0, ...sizes.filter((size): size is number => typeof size === 'number'));
}

function boxOf(node: SceneNode): Box | null {
  return 'absoluteBoundingBox' in node ? node.absoluteBoundingBox : null;
}

function gap(a: Box, b: Box | null): number {
  if (!b) return Infinity;
  const dx = Math.max(0, a.x - (b.x + b.width), b.x - (a.x + a.width));
  const dy = Math.max(0, a.y - (b.y + b.height), b.y - (a.y + a.height));
  return Math.hypot(dx, dy);
}

function isFillable(node: BaseNode | null): node is Fillable {
  return isSceneNode(node) && 'fills' in node;
}

/**
 * Puts each picture in place, cropped to fill its layer: fills a placeholder and hides its icon or initials, or adds
 * a picture layer where one is missing. Everything is one undo step.
 */
async function placeImages(images: ImageToPlace[]) {
  const results: Array<{ nodeId: string; ok: boolean; reason?: string }> = [];
  for (const image of images) {
    try {
      const picture = figma.createImage(image.bytes);
      const { node, hide } = image.add ? await addPictureLayer(image.add) : await existingPlaceholder(image);
      node.fills = [{ type: 'IMAGE', scaleMode: 'FILL', imageHash: picture.hash }];
      hideLayers(node, hide);
      results.push({ nodeId: node.id, ok: true });
    } catch (error) {
      results.push({ nodeId: image.nodeId, ok: false, reason: errorMessage(error) });
    }
  }
  const placed = results.filter((result) => result.ok).length;
  if (placed) {
    figma.commitUndo();
    figma.notify(`Placed ${placed} ${placed === 1 ? 'image' : 'images'}`);
  }
  return results;
}

async function existingPlaceholder(image: ImageToPlace): Promise<{ node: Fillable; hide: SceneNode[] }> {
  const node = await figma.getNodeByIdAsync(image.nodeId);
  if (!isFillable(node)) throw new Error('This layer no longer exists');
  const hide = await Promise.all((image.hide ?? []).map((id) => figma.getNodeByIdAsync(id)));
  return { node, hide: hide.filter(isSceneNode) };
}

/** Adds a picture layer where one is missing: a copy of a sibling's picture, or a new round avatar. */
async function addPictureLayer(add: MissingPicture): Promise<{ node: Fillable; hide: SceneNode[] }> {
  const parent = await figma.getNodeByIdAsync(add.parentId);
  if (parent?.type !== 'FRAME') throw new Error('This layer no longer exists');
  const template = add.templateId ? await figma.getNodeByIdAsync(add.templateId) : null;
  if (add.templateId && !isSceneNode(template)) throw new Error('The picture to copy no longer exists');
  const layer = isSceneNode(template) ? template.clone() : newAvatar(add.size ?? 40);
  try {
    parent.insertChild(Math.min(add.index, parent.children.length), layer);
  } catch (error) {
    layer.remove();
    throw error;
  }
  if (add.x !== undefined && add.y !== undefined) {
    layer.x = add.x;
    layer.y = add.y;
  }
  if (isSceneNode(template)) keepLayoutSizing(template, layer);
  const picture = followNames(layer, add.picturePath ?? []);
  if (!isFillable(picture)) {
    layer.remove();
    throw new Error("Couldn't find where the picture goes in the copy");
  }
  return { node: picture, hide: add.hideChildren && 'children' in picture ? [...picture.children] : [] };
}

function newAvatar(size: number): EllipseNode {
  const avatar = figma.createEllipse();
  avatar.name = 'Avatar';
  avatar.resize(size, size);
  return avatar;
}

/** A copy moved into an auto-layout frame should stretch or grow the way the original does. */
function keepLayoutSizing(original: SceneNode, copy: SceneNode) {
  if (!('layoutAlign' in original) || !('layoutAlign' in copy)) return;
  try {
    copy.layoutAlign = original.layoutAlign;
    copy.layoutGrow = original.layoutGrow;
  } catch {
    // The copy isn't in auto layout.
  }
}

/** Hides a placeholder's icon or initials, keeping its size if it is an auto-layout frame that hugged them. */
function hideLayers(node: Fillable, layers: SceneNode[]) {
  const { width, height } = node;
  for (const layer of layers) layer.visible = false;
  if ((node.width !== width || node.height !== height) && 'resize' in node) node.resize(width, height);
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
