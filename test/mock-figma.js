// An in-memory stand-in for the Figma plugin API, with just enough of it to run the plugin's real code.js.
//
// Like Figma, text layers keep a style per character, editing text throws unless its fonts were loaded, and
// clone() puts the copy on the current page. Things Figma would refuse are refused here too: editing a layer whose
// font is missing, adding layers to an instance, and editing text bound to a component property (the strictest
// case, which the plugin handles through the instance's property).
(function () {
  let nextId = 1;
  const nodes = new Map();
  const loadedFonts = new Set();
  const listeners = {};
  const storage = {};
  const log = { notify: [], commitUndo: 0, resize: [], focused: [], showUI: null, images: [] };
  const fontKey = (font) => `${font.family}/${font.style}`;
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  class Node {
    constructor(type, props = {}) {
      this.id = `1:${nextId++}`;
      this.type = type;
      this.name = props.name || type;
      this.parent = null;
      this.visible = props.visible !== false;
      this.x = props.x || 0;
      this.y = props.y || 0;
      this.width = props.width || 100;
      this.height = props.height || 40;
      this.fills = copy(props.fills) || [];
      this.cornerRadius = props.cornerRadius || 0;
      nodes.set(this.id, this);
    }

    resize(width, height) {
      this.width = width;
      this.height = height;
    }

    clone() {
      const clone = new Node(this.type, this);
      clone.name = this.name;
      figma.currentPage.appendChild(clone);
      return clone;
    }

    get absoluteTransform() {
      let x = this.x;
      let y = this.y;
      for (let parent = this.parent; parent && parent.type !== 'PAGE'; parent = parent.parent) {
        x += parent.x;
        y += parent.y;
      }
      return [[1, 0, x], [0, 1, y]];
    }

    get absoluteBoundingBox() {
      const [[, , x], [, , y]] = this.absoluteTransform;
      return { x, y, width: this.width, height: this.height };
    }

    remove() {
      if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    }
  }

  class Container extends Node {
    constructor(type, props) {
      super(type, props);
      this.children = [];
      if (props && props.layoutMode) this.layoutMode = props.layoutMode;
      for (const side of ['paddingTop', 'paddingBottom']) if (props && props[side] !== undefined) this[side] = props[side];
    }

    appendChild(child) {
      this.insertChild(this.children.length, child);
    }

    insertChild(index, child) {
      if (this.sealed) throw new Error('Cannot move node. New parent is an instance or is inside of an instance');
      if (child.parent === this) {
        const at = this.children.indexOf(child);
        this.children.splice(at, 1);
        if (at < index) index--;
      } else if (child.parent) {
        child.remove();
      }
      this.children.splice(Math.min(index, this.children.length), 0, child);
      child.parent = this;
    }

    findAllWithCriteria({ types }) {
      const found = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (types.includes(child.type)) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    }

    clone() {
      const clone = new Container(this.type, this);
      clone.name = this.name;
      for (const child of this.children) clone.appendChild(child.clone());
      figma.currentPage.appendChild(clone);
      return clone;
    }
  }

  class TextNode extends Node {
    constructor(props, runs) {
      super('TEXT', props);
      this.fontSize = props.fontSize || 14;
      this.hasMissingFont = Boolean(props.missingFont);
      this.componentPropertyReferences = props.boundTo ? { characters: props.boundTo } : null;
      this.chars = [];
      for (const [text, style] of runs) for (const c of text.split('')) this.chars.push({ c, style });
    }

    get characters() {
      return this.chars.map((ch) => ch.c).join('');
    }

    assertEditable() {
      if (this.componentPropertyReferences) throw new Error('Cannot edit text that is bound to a component property');
      if (this.hasMissingFont) throw new Error('Cannot write to node with missing font');
      for (const ch of this.chars) {
        if (!loadedFonts.has(fontKey(ch.style.fontName))) {
          throw new Error(`Cannot write to node with unloaded font "${ch.style.fontName.family} ${ch.style.fontName.style}"`);
        }
      }
    }

    insertCharacters(start, text, useStyle = 'BEFORE') {
      this.assertEditable();
      const from = Math.max(0, Math.min(this.chars.length - 1, useStyle === 'BEFORE' ? start - 1 : start));
      const style = this.chars[from].style;
      this.chars.splice(start, 0, ...text.split('').map((c) => ({ c, style })));
    }

    deleteCharacters(start, end) {
      this.assertEditable();
      this.chars.splice(start, end - start);
    }

    getRangeAllFontNames(start, end) {
      const fonts = new Map();
      for (const ch of this.chars.slice(start, end)) fonts.set(fontKey(ch.style.fontName), ch.style.fontName);
      return [...fonts.values()];
    }

    getStyledTextSegments(fields) {
      const segments = [];
      this.chars.forEach((ch, i) => {
        const last = segments[segments.length - 1];
        if (last && last.style === ch.style) {
          last.characters += ch.c;
          last.end = i + 1;
          return;
        }
        segments.push({ characters: ch.c, start: i, end: i + 1, style: ch.style });
      });
      return segments.map(({ style, ...segment }) => {
        for (const field of fields) segment[field] = style[field] === undefined ? null : style[field];
        return segment;
      });
    }

    clone() {
      const clone = new TextNode({ ...this, missingFont: this.hasMissingFont, boundTo: this.componentPropertyReferences?.characters }, []);
      clone.name = this.name;
      clone.chars = this.chars.map((ch) => ({ ...ch }));
      figma.currentPage.appendChild(clone);
      return clone;
    }
  }

  class PageNode extends Container {
    constructor(name) {
      super('PAGE', { name });
      this._selection = [];
    }

    get selection() {
      return this._selection;
    }

    set selection(value) {
      this._selection = [...value];
      setTimeout(() => (listeners.selectionchange || []).forEach((listener) => listener()), 0);
    }
  }

  const page = new PageNode('Onboarding');

  window.__html__ = '';
  window.figma = {
    mixed: Symbol('mixed'),
    currentPage: page,
    skipInvisibleInstanceChildren: false,
    showUI(html, options) {
      log.showUI = options;
      window.__mountUI(options);
    },
    ui: {
      onmessage: null,
      postMessage(message) {
        window.__toUI(message);
      },
      resize(width, height) {
        log.resize.push([width, height]);
      },
    },
    on(event, listener) {
      (listeners[event] = listeners[event] || []).push(listener);
    },
    clientStorage: {
      async getAsync(key) {
        return copy(storage[key]);
      },
      async setAsync(key, value) {
        storage[key] = copy(value);
      },
    },
    async getNodeByIdAsync(id) {
      const node = nodes.get(id);
      return node && (node.parent || node.type === 'PAGE') ? node : null;
    },
    async loadFontAsync(font) {
      if (font.family === 'Unavailable') throw new Error(`The font "${font.family} ${font.style}" could not be loaded`);
      loadedFonts.add(fontKey(font));
    },
    createEllipse() {
      const ellipse = new Node('ELLIPSE', { name: 'Ellipse', width: 100, height: 100, fills: [{ type: 'SOLID', color: { r: 0.85, g: 0.85, b: 0.85 } }] });
      page.appendChild(ellipse);
      return ellipse;
    },
    createImage(bytes) {
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('Image data must be a non-empty Uint8Array');
      log.images.push(bytes.length);
      return { hash: `image-${log.images.length}` };
    },
    notify(message) {
      log.notify.push(message);
    },
    commitUndo() {
      log.commitUndo++;
    },
    viewport: {
      zoom: 1,
      scrollAndZoomIntoView(list) {
        log.focused.push(list.map((node) => node.name));
        this.zoom = 5;
      },
    },
    async setCurrentPageAsync(newPage) {
      this.currentPage = newPage;
    },
  };

  // For building the sample document and for the test script to inspect it.
  window.mock = {
    log,
    storage,
    page,

    frame(props) {
      const frame = new Container('FRAME', { width: 375, height: 812, ...props });
      page.appendChild(frame);
      return frame;
    },

    /** A layer inside another: a RECTANGLE, ELLIPSE or VECTOR, or a FRAME that can hold layers itself. */
    shape(parent, type, props) {
      const node = type === 'FRAME' ? new Container(type, props) : new Node(type, props);
      parent.appendChild(node);
      return node;
    },

    text(parent, props, runs) {
      const text = new TextNode({ width: 300, height: 24, ...props }, runs);
      parent.appendChild(text);
      return text;
    },

    /** An instance whose text label is bound to a TEXT component property. */
    instance(parent, props, property, runs) {
      const instance = new Container('INSTANCE', { width: 200, height: 48, ...props });
      instance.componentProperties = { [property]: { type: 'TEXT', value: runs.map(([text]) => text).join('') } };
      instance.setProperties = (values) => {
        for (const [name, value] of Object.entries(values)) {
          instance.componentProperties[name].value = value;
          for (const text of instance.findAllWithCriteria({ types: ['TEXT'] })) {
            if (text.componentPropertyReferences?.characters !== name) continue;
            text.chars = value.split('').map((c) => ({ c, style: text.chars[0].style }));
          }
        }
      };
      parent.appendChild(instance);
      instance.appendChild(new TextNode({ name: 'Label', boundTo: property }, runs));
      instance.sealed = true;
      return instance;
    },

    byName(name) {
      return [...nodes.values()].find((node) => node.name === name && (node.parent || node.type === 'PAGE'));
    },

    select(names) {
      page.selection = names.map((name) => this.byName(name));
    },

    /** A plain description of a layer tree: each text layer's text and its style runs ("Bold/black", "Medium/blue/link"…). */
    dump(node = page) {
      if (node.type === 'TEXT') {
        const runs = node.getStyledTextSegments(['fontName', 'fills', 'hyperlink'])
          .map((s) => [s.characters, `${s.fontName.style}/${s.fills}${s.hyperlink ? '/link' : ''}`]);
        return { name: node.name, text: node.characters, runs };
      }
      return { name: node.name, type: node.type, x: node.x, y: node.y, children: (node.children || []).map((child) => this.dump(child)) };
    },
  };
})();
