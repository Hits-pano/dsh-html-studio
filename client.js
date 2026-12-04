/**
 * Browser side of the editor plugin.
 *
 * A visual editor for the article: click any element to select it, edit its
 * style or text in a right-hand panel, and undo/redo with Ctrl+Z / Ctrl+Y.
 *
 * Design notes
 * - The editor state is one document string plus a history of whole documents.
 *   Undo and redo are therefore exact: a restore is a string swap, not a
 *   reverse-diff that could drift from the file.
 * - Editing happens on a *live* DOM the editor owns; nothing is written to disk
 *   until 保存.
 * - Keyboard shortcuts only fire while focus is inside the editor, so they
 *   never steal Ctrl+Z from the chat composer.
 */

const PLUGIN_ID = '@local/dsh-wechat-typeset'
const EDITOR_KIND = 'wechat-typeset'
const ROUTE = '/dsh-wechat-typeset/article'

/**
 * A publicly hosted grey placeholder image.
 *
 * It has to be an http(s) URL rather than inline data: WeChat strips data-URL
 * images when content is pasted, and only a real image element offers its
 * "replace image" action. The tile is intentionally plain — it is meant to be
 * swapped out, and a broken-looking square makes that obvious.
 */
const PLACEHOLDER_URL = 'https://placehold.co/800x450/dddddd/888888/png?text=IMAGE'
const FILES_ROUTE = '/dsh-wechat-typeset/article-files'
const ACTION_ROUTE = '/dsh-wechat-typeset/article-action'
// Where the userscript push is read back from (host side stores it).
const PUSH_ROUTE = '/dsh-wechat-typeset/push'
// The userscript posts to a fixed local port, not the DSH one: the DSH port
// changes between launches and an installed userscript cannot follow it.
const PUSH_POST_PATH = '/dsh-wechat-typeset/editor-html'
const PUSH_PORT = 8899



/** Elements the editor treats as selectable: text runs and structural blocks. */
// Every block that can be selected or edited. All six heading levels are listed:
// a document may use any of them, and a level missing here simply cannot be
// clicked or styled at all.
// Everything the insert menu can add, in display order. A leading marker keeps
// the three families readable without nested <optgroup> elements.

/**
 * The WeChat platform CSS, scoped to the editor canvas.
 *
 * WeChat applies this stylesheet to published articles. The editor canvas lives
 * in the host document,
 * so the same blanket selectors would restyle the whole panel. Every rule that
 * targets document content is therefore narrow-cast under `#studio-canvas`
 * (the wrapper that holds the live surface), while the `msg-content` rules keep
 * their original selectors because the wrapper also carries that class. Page
 * scaffolding (`html`, `body`, `#main-content`, the print block) is left out:
 * the editor shows the article, not the share page shell around it.
 */
const SCOPED_WECHAT_CSS = `#studio-canvas{max-width:100%;min-width:0;}
#studio-canvas,#studio-canvas *{max-width:100%!important;margin:0;padding:0;box-sizing:border-box!important;-webkit-box-sizing:border-box!important;word-wrap:break-word!important}
#studio-canvas h1,#studio-canvas h2,#studio-canvas h3,#studio-canvas h4,#studio-canvas h5,#studio-canvas h6{font-weight:400;font-size:16px}
#studio-canvas a{color:#607fa6;text-decoration:none}
#studio-canvas p{clear:both;margin:0 0;min-height:1em;white-space:normal;}
#studio-canvas img{*zoom:1;max-width:100%;*max-width:96%;height:auto!important;}
#studio-canvas table{border-collapse:collapse;display:table;width:100%!important;}
#studio-canvas td,#studio-canvas th{word-wrap:break-word;word-break:break-all;-webkit-hyphens:auto;-ms-hyphens:auto;hyphens:auto;padding:5px 10px;border:1px solid #DDD;}
#studio-canvas fieldset{border:0 none;}
#studio-canvas fieldset img{width:100%;max-width:-moz-fit-content;max-width:-webkit-fit-content;}
.msg-content{overflow:hidden;color:#3e3e3e;position:relative;text-align:justify;}
.msg-content *{max-width:100%!important;box-sizing:border-box!important;-webkit-box-sizing:border-box!important;word-wrap:break-word!important}
.msg-content p{clear:both;min-height:1em;white-space:normal;}
.msg-content em{font-style:italic}
.msg-content fieldset{min-width:0}
.msg-content .list-paddingleft-2{padding-left:30px}
.msg-content blockquote{margin:0;padding-left:10px;border-left:3px solid #dbdbdb}
.msg-content{font-size:17px;font-family:微软雅黑!important;}
.clearfix:before,.clearfix:after{content:" ";display:table;}
.clearfix:after{clear:both;}
`

const INSERT_ITEMS = [
  ['h1', '— 大标题 h1'],
  ['h2', '— 小标题 h2'],
  ['h3', '— 章节标题 h3'],
  ['h4', '— 最小标题 h4'],
  ['p', '— 正文段落 p'],
  ['img:wide', '■ 占位框 满宽 16:9'],
  ['img:square', '■ 占位框 方形 1:1'],
  ['img:portrait', '■ 占位框 竖图 3:4'],
  ['img:half', '■ 占位框 半宽 16:9'],
  ['hr', '—— 分隔线'],
]

const SELECTABLE = 'h1, h2, h3, h4, h5, h6, p, span, img, section, td, table, div, ul, ol, li'

/** Style properties exposed in the panel. */
/**
 * Style fields, split by what they describe.
 *
 * `text` shapes the glyphs; `box` shapes the surface behind them. Keeping them
 * apart is what lets a numbered square be tuned as a coloured box with its own
 * size while its digits are tuned separately.
 */
const TEXT_FIELDS = [
  {
    key: 'font-family',
    label: '字体',
    type: 'select',
    // Only faces that actually exist on phones and in WeChat's webview are
    // offered by name; anything else falls back to the reader's default font.
    options: [
      '',
      "-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif",
      "'Microsoft YaHei',sans-serif",
      "'PingFang SC',sans-serif",
      'system-ui,sans-serif',
      'serif',
      "'SimSun',serif",
      "'SimHei',sans-serif",
      "'KaiTi',serif",
      'monospace',
      "Consolas,Menlo,monospace",
    ],
    labels: {
      '': '默认',
      "-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif": '系统无衬线（苹方 / 雅黑）',
      "'Microsoft YaHei',sans-serif": '微软雅黑',
      "'PingFang SC',sans-serif": '苹方',
      'system-ui,sans-serif': '系统默认',
      'serif': '衬线体',
      "'SimSun',serif": '宋体',
      "'SimHei',sans-serif": '黑体',
      "'KaiTi',serif": '楷体',
      'monospace': '等宽',
      'Consolas,Menlo,monospace': 'Consolas 等宽',
    },
  },
  { key: 'font-size', label: '字号', type: 'px' },
  // A slider reads faster than a list here: weight is a continuum, and the
  // common values are neighbouring steps of the same scale.
  { key: 'font-weight', label: '字重', type: 'weight' },
  // Same as px, but the unit is stripped from the field so only the number shows.
  { key: 'letter-spacing', label: '字距', type: 'pxBare' },
  // Line height is usually a bare multiplier (1.9) in this article, not a
  // length; forcing px on it turned 1.9 into 1.9px, which is invisible.
  { key: 'line-height', label: '行高', type: 'lineHeight' },
  { key: 'color', label: '文字颜色', type: 'color' },
  { key: 'opacity', label: '透明度', type: 'text', placeholder: '0 ~ 1' },
]

// Alignment lives in its own group: unlike font and colour, it applies to any
// box — a table cell aligning to its row is exactly what it is used for — so it
// must stay reachable on containers too.
const ALIGN_FIELDS = [
  { key: 'text-align', label: '水平对齐', type: 'align', axis: 'h' },
  { key: 'vertical-align', label: '垂直对齐', type: 'align', axis: 'v' },
]

// Border settings get their own group: they describe the edge of the box, which
// is a different idea from its fill and size.
const BORDER_FIELDS = [
  { key: 'border', label: '边框', type: 'text', placeholder: '如 1px solid #ccc' },
]

const BOX_FIELDS = [
  { key: 'background-color', label: '背景色', type: 'color' },
  { key: 'width', label: '宽度', type: 'px' },
  { key: 'height', label: '高度', type: 'px' },
  { key: 'min-height', label: '最小高度', type: 'px' },
  { key: 'border-radius', label: '圆角', type: 'px' },
]

/**
 * The four directions of a box model edge.
 *
 * Spacing is set per side rather than with the `padding`/`margin` shorthand:
 * a shorthand would overwrite the other three sides, and the article already
 * mixes `padding:3px 8px` with `padding:0`, so reading them back as four
 * independent values is the only way the panel can show the truth.
 */
const BOX_EDGES = [
  { side: 'top', label: '上' },
  { side: 'right', label: '右' },
  { side: 'bottom', label: '下' },
  { side: 'left', label: '左' },
]

const INPUT = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '3px 6px',
  borderRadius: '5px',
  border: '1px solid rgba(128,128,128,0.35)',
  background: 'transparent',
  color: 'inherit',
  fontSize: '11px',
}

const BTN = {
  padding: '3px 8px',
  borderRadius: '5px',
  border: '1px solid rgba(128,128,128,0.35)',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  fontSize: '11px',
}

window.__ModuleLoader__.load({
  id: PLUGIN_ID,
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /**
     * The tab title: the open file's name, or the plugin name before one is opened.
     *
     * The title renders in its own slot, so it cannot read the body's state.
     * A tiny module-level store with subscribers keeps the two in step — a plain
     * variable would update without React ever re-rendering the title, leaving
     * the tab stuck on its initial text.
     */
    const titleStore = { text: '公众号排版', listeners: new Set() }

    function setTitleText(next) {
      if (titleStore.text === next) return
      titleStore.text = next
      titleStore.listeners.forEach((listener) => listener(next))
    }

    function StudioTitle() {
      const [text, setText] = React.useState(titleStore.text)
      React.useEffect(() => {
        const listener = (next) => setText(next)
        titleStore.listeners.add(listener)
        // Pick up any change made between render and subscribe.
        setText(titleStore.text)
        return () => titleStore.listeners.delete(listener)
      }, [])
      return h('span', { style: { opacity: 0.9 } }, text)
    }

    /** Parses `style="..."` into a plain object, keeping kebab-case keys. */
    function readStyleMap(text) {
      const out = {}
      for (const part of String(text ?? '').split(';')) {
        const i = part.indexOf(':')
        if (i < 0) continue
        const key = part.slice(0, i).trim().toLowerCase()
        const value = part.slice(i + 1).trim()
        if (key) out[key] = value
      }
      return out
    }

    /** Writes a style object back to a `style` attribute value. */
    function styleToString(obj) {
      return Object.entries(obj)
        .filter(([, v]) => v !== '' && v != null)
        .map(([k, v]) => `${k}: ${v}`)
        .join('; ')
    }

    /**
     * True for every spelling of "no colour": the empty string, the
     * transparent keyword, and rgba(r,g,b,0) — which is what
     * getComputedStyle returns for an element with no background set.
     * Treating that last form as a colour is what made an untouched element
     * look like it had a black background.
     */
    function isTransparentColor(value) {
      const text = String(value ?? '').replace(/\s+/g, '').toLowerCase()
      if (text === '' || text === 'transparent' || text === 'none') return true
      const rgba = text.match(/^rgba\(([^)]+)\)$/)
      if (rgba) {
        const parts = rgba[1].split(',').map((v) => parseFloat(v))
        // alpha is the fourth component; 0 means fully transparent
        if (parts.length === 4 && parts[3] === 0) return true
      }
      return false
    }

    /** Converts `rgb(210,215,222)`, `#d2d7de` or `rgba(...)` to `#rrggbb`. */
    function toHexColor(value) {
      const text = String(value ?? '').trim().toLowerCase()
      if (!text) return ''
      if (/^#[0-9a-f]{6}$/.test(text)) return text
      if (/^#[0-9a-f]{3}$/.test(text)) {
        return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`
      }
      const rgba = text.match(/^rgba?\(([^)]+)\)$/)
      if (rgba) {
        const parts = rgba[1].split(',').map((v) => parseFloat(v))
        const [r, g, b] = parts
        if ([r, g, b].every((v) => Number.isFinite(v))) {
          const hex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
          return `#${hex(r)}${hex(g)}${hex(b)}`
        }
      }
      if (text === 'transparent') return ''
      return ''
    }

    /**
     * Reads an element's *effective* style: the browser's computed values for
     * the properties the panel exposes, with the inline declaration taking
     * precedence so an explicit override is shown even when it equals the
     * inherited value.
     */
    function readEffectiveStyle(el) {
      const computed = window.getComputedStyle(el)
      const inline = readStyleMap(el.getAttribute('style'))
      const pick = (key) => (Object.prototype.hasOwnProperty.call(inline, key) ? inline[key] : computed.getPropertyValue(key))
      return {
        'font-family': pick('font-family') || '',
        'color': pick('color') || '',
        'background-color': pick('background-color') || '',
        'font-size': pick('font-size') || '',
        'font-weight': pick('font-weight') || '',
        'letter-spacing': pick('letter-spacing') || '',
        'line-height': pick('line-height') || '',
        'text-align': pick('text-align') || '',
        // Four sides for each edge. getComputedStyle always reports them
        // individually even when the source used a shorthand, so a value like
        // `padding:3px 8px` shows up as 3/8/3/8.
        'margin-top': pick('margin-top') || '',
        'margin-right': pick('margin-right') || '',
        'margin-bottom': pick('margin-bottom') || '',
        'margin-left': pick('margin-left') || '',
        'padding-top': pick('padding-top') || '',
        'padding-right': pick('padding-right') || '',
        'padding-bottom': pick('padding-bottom') || '',
        'padding-left': pick('padding-left') || '',
        'width': pick('width') || '',
        'height': pick('height') || '',
        'min-height': pick('min-height') || '',
        'border-radius': pick('border-radius') || '',
        'border': pick('border') || '',
        'opacity': pick('opacity') || '',
      }
    }

    /** Every text node under an element, in document order, ignoring blank ones. */
    function textNodesOf(el) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const nodes = []
      let node = walker.nextNode()
      while (node) {
        nodes.push(node)
        node = walker.nextNode()
      }
      return nodes
    }

    /**
     * Reads an element's editable text, keeping <br> as a line break.
     * The panel shows one line per text run so the user sees the real shape of
     * the paragraph rather than a soup of collapsed spaces.
     */
    function readEditableText(el) {
      if (el.tagName === 'IMG') return el.getAttribute('src') ?? ''
      // Walk the children in order so <br> becomes a real newline: the text box
      // has to show the same line breaks the page does, or editing a paragraph
      // would silently join its lines together.
      let out = ''
      const walk = (node) => {
        if (node.nodeType === 3) {
          out += node.nodeValue ?? ''
          return
        }
        if (node.nodeType !== 1) return
        const tag = node.tagName.toLowerCase()
        if (tag === 'br') {
          out += '\n'
          return
        }
        Array.from(node.childNodes).forEach(walk)
      }
      Array.from(el.childNodes).forEach(walk)
      return out
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/^\s+|\s+$/g, '')
    }

    /**
     * Writes text back without touching the element's structure.
     *
     * Assigning textContent would replace every child node, which is exactly
     * what destroyed <strong> and <span> styling on edit. Instead the text
     * nodes are updated in place: the first one receives the whole new text and
     * the rest are emptied. Tags, attributes and <br> all survive.
     */
    function writeEditableText(el, value) {
      // Normalise tabs and trailing spaces, but keep newlines: they are what the
      // text box offers as a way to start a new line.
      const next = String(value ?? '').replace(/[ \t]+/g, ' ').replace(/^\s+|\s+$/g, '')

      // A newline in a text node collapses to a space on the page, so the box
      // has to become <br> elements. Rebuilding the children is safe only when
      // nothing styled would be lost — so <br> does not block it, because a
      // break is exactly what is being rebuilt. Any other element (a <span>, an
      // <img>) does block it, and the text-only rewrite below flattens newlines.
      const nodes = textNodesOf(el)
      const hasStyledChildren = Array.from(el.childNodes).some(
        (node) => node.nodeType === 1 && node.tagName.toLowerCase() !== 'br',
      )

      if (next.includes('\n') && nodes.length > 0 && !hasStyledChildren) {
        el.textContent = ''
        next.split('\n').forEach((line, index) => {
          if (index > 0) el.appendChild(document.createElement('br'))
          if (line) el.appendChild(document.createTextNode(line))
        })
        return
      }

      // No newlines: write into the first text node and blank the rest, leaving
      // any elements (and their styling) untouched.
      const flat = next.replace(/\n+/g, ' ')
      if (nodes.length === 0) {
        el.appendChild(document.createTextNode(flat))
        return
      }
      nodes[0].nodeValue = flat
      for (let i = 1; i < nodes.length; i += 1) nodes[i].nodeValue = ''
    }

    /**
     * Selection registry.
     *
     * Element ids live in these two maps, never in the DOM: the editor re-reads
     * the whole document from root.innerHTML on every commit, so any marker
     * written as an attribute would be captured into the article and exported.
     * byElement answers "what is this node's id" in O(1); byId answers the
     * reverse for the panel's lookups.
     */
    const byElement = new WeakMap()
    const byId = new Map()
    let idSeq = 0

    function tagElement(el) {
      let id = byElement.get(el)
      if (id === undefined) {
        id = `c${++idSeq}`
        byElement.set(el, id)
        byId.set(id, el)
      }
      return id
    }

    function elementOf(id) {
      const el = byId.get(id)
      // A re-render replaces every node, so a stale entry means the id is dead.
      return el && el.isConnected ? el : undefined
    }

    /**
     * Colours for each token kind in the code panel.
     *
     * Chosen against the article's dark palette: warm for tags, green for
     * attribute values, cool grey for text, dim for punctuation so structure
     * recedes and content reads first.
     */
    const CODE_COLORS = {
      punct: { color: '#7d8590' },
      tag: { color: '#e8873a' },
      attr: { color: '#ffb340' },
      value: { color: '#7ec699' },
      text: { color: '#d2d7de' },
      plain: { color: '#a3aab3' },
      comment: { color: '#6b727c', fontStyle: 'italic' },
    }

    /**
     * The highlight drawn over the selected element's source.
     *
     * A soft blue wash with a breathing animation: a static block colour was hard
     * to pick out in a wall of text, and a blinking cursor-like flash was
     * distracting. Uses the same keyframes name as the editor selection so both
     * breathe in step.
     */
    const CODE_HIT_STYLE = {
      // No radius or outline: the highlight is split into one span per token,
      // and per-span borders turned it into a row of separate boxes. A flat
      // wash that only changes colour reads as one continuous band.
      background: 'rgba(36,123,191,0.30)',
      animation: 'dsh-code-breathe 1.6s ease-in-out infinite',
    }

    /**
     * Splits HTML into coloured tokens for the code panel.
     *
     * Returns an array of `{ text, kind }` runs. The kinds map to colours in the
     * panel's stylesheet. Kept as a plain function so the panel can re-tokenise
     * on every keystroke without touching React state.
     *
     * Approach: a single regex over the source, matching comments, tags, and
     * plain text in order, so nothing is scanned twice. Inside a tag the
     * attributes are picked out separately.
     */
    function tokenizeHtml(source) {
      const runs = []
      const push = (text, kind) => {
        if (text) runs.push({ text, kind })
      }

      // Splits one tag's inner text into name / attribute / value / punctuation.
      const pushTagInner = (inner) => {
        const matchName = inner.match(/^([a-zA-Z][\w-]*)/)
        let rest = inner
        if (matchName) {
          push(matchName[1], 'tag')
          rest = inner.slice(matchName[1].length)
        }
        // Attribute name = value pairs, quotes kept, order preserved.
        const attrRe = /(\s+)([\w:-]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)?/g
        let cursor = 0
        let m
        while ((m = attrRe.exec(rest))) {
          if (m.index > cursor) push(rest.slice(cursor, m.index), 'plain')
          push(m[1], 'plain')
          push(m[2], 'attr')
          if (m[3]) push(m[3], 'plain')
          if (m[4]) push(m[4], 'value')
          cursor = m.index + m[0].length
        }
        if (cursor < rest.length) push(rest.slice(cursor), 'plain')
      }

      const pattern = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>/g
      let last = 0
      let match
      while ((match = pattern.exec(source))) {
        if (match.index > last) push(source.slice(last, match.index), 'text')
        const token = match[0]
        if (token.startsWith('<!--')) {
          push(token, 'comment')
        } else {
          // Opening "<" or "</", then the inner part, then ">".
          const isClose = token.startsWith('</')
          const open = isClose ? '</' : '<'
          push(open, 'punct')
          const inner = token.slice(open.length, token.endsWith('>') ? -1 : undefined)
          if (isClose) {
            push(inner, 'tag')
          } else {
            pushTagInner(inner)
          }
          if (token.endsWith('>')) push('>', 'punct')
        }
        last = match.index + token.length
      }
      if (last < source.length) push(source.slice(last), 'text')
      return runs
    }

    /**
     * Finds the source range of an element.
     *
     * The editor holds a parsed DOM while the panel shows the serialised
     * string, so the two are not index-aligned. This counts the element's
     * ordinal among same-named elements in the tree, then takes the same
     * ordinal occurrence of that tag in the text. Auto-wrapping spans are
     * skipped: they do not exist in the saved document.
     */
    function locateElementInSource(root, el, source) {
      if (!root || !el || !source) return null
      if (el.hasAttribute && el.hasAttribute('data-wechat-typeset-bare')) return null

      const tag = el.tagName.toLowerCase()
      const sameTag = Array.prototype.filter.call(
        root.querySelectorAll(el.tagName),
        (node) => !(node.hasAttribute && node.hasAttribute('data-wechat-typeset-bare')),
      )
      const ordinal = sameTag.indexOf(el)
      if (ordinal < 0) return null

      const lower = source.toLowerCase()
      const needle = '<' + tag
      let seen = -1
      let from = 0
      for (;;) {
        const at = lower.indexOf(needle, from)
        if (at < 0) return null
        const next = source.charAt(at + needle.length)
        if (next === '>' || next === '/' || next === '' || /\s/.test(next)) {
          seen += 1
          if (seen === ordinal) {
            const end = findSourceEnd(source, at, tag)
            const stop = end == null ? source.indexOf('>', at) + 1 : end
            return stop > at ? { start: at, end: stop } : null
          }
        }
        from = at + needle.length
      }
    }

    /** Offset just past a matching closing tag, or null. */
    function findSourceEnd(source, start, tag) {
      const lower = source.toLowerCase()
      const openTag = '<' + tag
      const closeTag = '</' + tag
      let depth = 0
      let i = start
      while (i < source.length) {
        if (source.startsWith('<!--', i)) {
          const skip = source.indexOf('-->', i)
          if (skip < 0) return null
          i = skip + 3
          continue
        }
        if (lower.startsWith(closeTag, i)) {
          depth -= 1
          const gt = source.indexOf('>', i)
          if (gt < 0) return null
          if (depth === 0) return gt + 1
          i = gt + 1
          continue
        }
        if (lower.startsWith(openTag, i)) {
          const next = source.charAt(i + openTag.length)
          if (next === '>' || next === '/' || next === '' || /\s/.test(next)) {
            const gt = source.indexOf('>', i)
            if (gt < 0) return null
            if (source.charAt(gt - 1) !== '/') depth += 1
            i = gt + 1
            continue
          }
        }
        i += 1
      }
      return null
    }

    /** Shared look for the right-click menu's rows. */
    const menuItem = () => ({
      display: 'block',
      width: '100%',
      textAlign: 'left',
      padding: '6px 8px',
      border: 'none',
      borderRadius: '4px',
      background: 'transparent',
      color: '#d2d7de',
      cursor: 'pointer',
      fontSize: '12px',
      transition: 'background 120ms',
    })

    /**
     * Wraps each run of bare text inside a block in its own `<span>`.
     *
     * Only worth doing when the block MIXES bare text with elements: there, a
     * click on the plain part can only select the whole block, so wrapping makes
     * each part separately clickable.
     *
     * A block whose entire content is one run of text is left alone. Wrapping it
     * added a phantom span that could be selected one level down, yet it is
     * removed again on save — editing it there lost the change. The block itself
     * already is the text.
     */
    function wrapBareRuns(host) {
      if (!host || !host.childNodes) return
      const runs = []
      let current = null
      Array.from(host.childNodes).forEach((node) => {
        if (node.nodeType === 3 && (node.nodeValue ?? '').trim()) {
          current = current ?? []
          current.push(node)
          if (!runs.includes(current)) runs.push(current)
        } else {
          // Any element — including <br> — ends the current run.
          current = null
        }
      })
      // Wrapping is only worth it when the block MIXES text with something
      // styled. A block made purely of text and line breaks is one editable
      // run — splitting it into per-line spans turned the paragraph into "a
      // container with children", which hid its text field and made the line
      // breaks impossible to keep editing after the first Enter.
      const hasStyledChild = Array.from(host.childNodes).some(
        (node) => node.nodeType === 1 && node.tagName.toLowerCase() !== 'br',
      )
      if (!hasStyledChild) return
      runs.forEach((nodes) => {
        if (!nodes.length || !nodes[0].parentNode) return
        const span = document.createElement('span')
        span.setAttribute('data-wechat-typeset-bare', '')
        nodes[0].parentNode.insertBefore(span, nodes[0])
        nodes.forEach((node) => span.appendChild(node))
      })
    }

    /**
     * Catches render errors and shows them instead of a blank pane.
     *
     * Without this, any exception thrown while rendering the editor unmounts the
     * whole editor and leaves an empty panel with no clue why. Seeing the message
     * and component stack on screen is the difference between fixing a bug in one
     * pass and guessing at it across many restarts.
     */
    class StudioErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null, info: null }
        this.handleReload = this.handleReload.bind(this)
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        this.setState({ info })
        // Keep the details in the console too, for copy-paste.
        try {
          console.error('[dsh-wechat-typeset] render failed', error, info)
        } catch {}
      }

      handleReload() {
        this.setState({ error: null, info: null })
      }

      render() {
        const { error, info } = this.state
        if (!error) return this.props.children
        const message = String((error && error.message) || error)
        const stack = (info && info.componentStack) || ''
        return h(
          'div',
          {
            style: {
              padding: '16px',
              fontFamily: 'Consolas,Menlo,monospace',
              fontSize: '11px',
              lineHeight: 1.7,
              color: '#d2d7de',
              background: '#22262d',
              height: '100%',
              boxSizing: 'border-box',
              overflow: 'auto',
            },
          },
          h('div', { style: { color: '#e8873a', fontWeight: 600, marginBottom: '8px' } }, '页面渲染出错了'),
          h('div', { style: { marginBottom: '4px', opacity: 0.6 } }, '错误信息（请把这段发给助手）：'),
          h(
            'div',
            {
              style: {
                padding: '8px',
                borderRadius: '4px',
                background: 'rgba(232,135,58,0.12)',
                border: '1px solid rgba(232,135,58,0.35)',
                color: '#ffb340',
                marginBottom: '10px',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                userSelect: 'text',
              },
            },
            message,
          ),
          stack
            ? h(
                React.Fragment,
                null,
                h('div', { style: { marginBottom: '4px', opacity: 0.6 } }, '出错位置：'),
                h(
                  'div',
                  {
                    style: {
                      padding: '8px',
                      borderRadius: '4px',
                      background: 'rgba(128,128,128,0.10)',
                      whiteSpace: 'pre-wrap',
                      opacity: 0.8,
                      marginBottom: '10px',
                      userSelect: 'text',
                    },
                  },
                  stack.trim(),
                ),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              onClick: this.handleReload,
              style: {
                padding: '5px 12px',
                borderRadius: '6px',
                border: '1px solid #3a4049',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: '11px',
              },
            },
            '重试渲染',
          ),
        )
      }
    }

    function StudioBody() {
      const [phase, setPhase] = React.useState('list')
      const [error, setError] = React.useState('')

      // The live document. history holds whole snapshots for undo/redo.
      // The live document. `history` holds whole snapshots for undo/redo.
      const [doc, setDoc] = React.useState('')
      const [history, setHistory] = React.useState([])
      const [future, setFuture] = React.useState([])
      const [savedDoc, setSavedDoc] = React.useState('')

      // Which article the editor is editing; empty means the file list is shown.
      const [openedFile, setOpenedFile] = React.useState('')
      const [files, setFiles] = React.useState([])
      const [filesError, setFilesError] = React.useState('')
      const [folder, setFolder] = React.useState('')
      // Right-click menu: `{ x, y, tag, path }` or null when closed.
      const [menu, setMenu] = React.useState(null)
      // Direct handle on the menu element, so the outside-click test does not
      // depend on a class lookup that could race the unmount.
      const menuRef = React.useRef(null)

      const [selectedPath, setSelectedPath] = React.useState('')
      // Mirrors `selectedPath` for the render effect, which must know the
      // current selection without re-running on every selection change.
      const selectedPathRef = React.useRef('')
      // Mirror of `moveMode` for the long-lived editor event handlers.
      const moveModeRef = React.useRef(false)
      // Latest drop target during a drag, read on release.
      const dropRef = React.useRef(null)
      // After a structural edit the element's ordinal changes, so the generic
      // index-based restore would settle on whatever now occupies the old slot.
      // A move sets this to a locator computed from the element's own content,
      // and the render effect prefers it over the index.
      const restoreHintRef = React.useRef(null)

      // Keep the ref in step with the state; the render effect reads the ref so
      // it does not have to depend on the selection.
      React.useEffect(() => {
        selectedPathRef.current = selectedPath
      }, [selectedPath])


      const [selectedTag, setSelectedTag] = React.useState('')
      const [selectedStyle, setSelectedStyle] = React.useState({})
      const [selectedText, setSelectedText] = React.useState('')
      const [imgWidth, setImgWidth] = React.useState('')
      // Box-model panels start collapsed: four fields per edge would otherwise
      // push every other style control out of view.
      const [boxOpen, setBoxOpen] = React.useState(false)
      // Which property groups are expanded. All open on first use so nothing is
      // hidden when the panel is first opened.
      const [openGroups, setOpenGroups] = React.useState({ text: true, align: true, box: true, border: true })
      // Screen-space rectangle of the selected element INCLUDING its margins.
      // outline/border cannot reach past the margin box, so the highlight is
      // drawn as an overlay sized from this instead.
      const [selRect, setSelRect] = React.useState(null)
      // Drag state: `{ active, drop }` while dragging an element, where `drop`
      // holds the computed insertion point `{ parentId, beforeId, top, left, width }`.
      const [drag, setDrag] = React.useState(null)
      // Move mode: entered from the right-click menu. While on, the editor
      // ignores selection and only answers drags; leaving it is explicit, via
      // 保存位置 or Escape. This keeps "move" a deliberate act rather than
      // something a stray drag on a handle can start.
      const [moveMode, setMoveMode] = React.useState(false)
      // In-app prompt. `window.prompt` is unavailable in this host, so naming a
      // new or renamed article needs a dialog drawn by the plugin itself.
      // `{ title, value, onSubmit }` or null.
      const [promptState, setPromptState] = React.useState(null)

      // Keep the ref in step with the state; the editor event handlers read it
      // so they do not depend on the selection changing.
      React.useEffect(() => {
        moveModeRef.current = moveMode
      }, [moveMode])
      // What the last click actually hit; shown in the toolbar for diagnosis.
      const [hitInfo, setHitInfo] = React.useState('')
      // The editor column shows either the document or its copyable source;
      // a tab row under the toolbar switches between them.
      const [viewTab, setViewTab] = React.useState('preview')
      // Canvas display width, so the article can be previewed at phone widths.
      // 560 is the natural width the editor has always used.
      const [canvasWidth, setCanvasWidth] = React.useState(560)
      // The import dialog lists the .html files already in this folder. An OS
      // file picker was tried and abandoned: it needs a separate process, which
      // endpoint protection flags and DSH blocks.
      const [importOpen, setImportOpen] = React.useState(false)
      const [importList, setImportList] = React.useState([])
      const [importError, setImportError] = React.useState('')
      // Navigation state for the import browser: current directory, its parent,
      // the sub-folders shown alongside the files, and the folder it opens in.
      const [importDirs, setImportDirs] = React.useState([])
      const [importPath, setImportPath] = React.useState('')
      const [importParent, setImportParent] = React.useState('')
      const [importStart, setImportStart] = React.useState('')
      // What the path box shows. Kept apart from importPath so typing does not
      // fight with navigation: it is only committed on Enter or the button.
      const [importTyped, setImportTyped] = React.useState('')
      // Share of the pane given to the code panel; the editor takes the rest.
      // `lastCodeShare` remembers the expanded size so the toggle can restore it
      // instead of always snapping back to the default.
      // Dragging the divider writes this, so the split survives a re-render.
      const [codeShare, setCodeShare] = React.useState(60)
      const [lastCodeShare, setLastCodeShare] = React.useState(60)
      // The coloured layer under the textarea; kept in sync by syncCodeScroll.
      const codeLayerRef = React.useRef(null)
      // Source range to highlight, with a token so the same range can re-flash.
      const [codeHit, setCodeHit] = React.useState(null)
      // Draft text while editing in the code panel; null means "mirror doc".
      const [codeDraft, setCodeDraft] = React.useState(null)
      // The textarea in the code panel, for scrolling to the highlight.
      const codeBoxRef = React.useRef(null)
      const [copiedCode, setCopiedCode] = React.useState(false)
      // Flips the editor's own copy button to "已复制" briefly after a copy.
      const [editorCopied, setEditorCopied] = React.useState(false)
      // WeChat push panel: whether it is open, what the last push looks like,
      // plus the busy/copied flags its two buttons show.
      const [pushOpen, setPushOpen] = React.useState(false)
      const [pushInfo, setPushInfo] = React.useState(null)
      const [pushBusy, setPushBusy] = React.useState(false)
      const [pushCopied, setPushCopied] = React.useState(false)
      // Port the userscript posts to. Editable so it can be pointed at the DSH
      // port when the fixed one is taken or blocked.
      const [pushPortInput, setPushPortInput] = React.useState(String(PUSH_PORT))
      // A push that arrived while the panel was closed; shown as a popup so the
      // user can choose overwrite / new before anything is touched.
      const [pushNotice, setPushNotice] = React.useState(null)
      const [pushConfirm, setPushConfirm] = React.useState(false)

      const [status, setStatus] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const surfaceRef = React.useRef(null)
      // Positioned ancestor of both the document and the selection overlay.
      const stageRef = React.useRef(null)
      const wrapRef = React.useRef(null)

      // True when the editor DOM holds style edits not yet written into `doc`.
      const [styleDirty, setStyleDirty] = React.useState(false)
      // Bumped after every direct DOM style write. The selection box measures
      // the element's box, and applyStyle deliberately does NOT touch `doc`
      // (rebuilding the editor per keystroke made the menu blink), so without a
      // separate signal the overlay stayed where the element used to be.
      const [styleVersion, setStyleVersion] = React.useState(0)
      // The file counts as changed if either `doc` moved or styles were edited.
      const dirty = doc !== savedDoc || styleDirty
      const canUndo = history.length > 0
      const canRedo = future.length > 0

      /** Pushes the current document onto the undo stack before a change. */
      /**
       * Produces the document HTML with no editor-only decoration.
       *
       * The selection highlight is a class on a real element, so it would be
       * captured by innerHTML and exported. Every path that reads the document
       * goes through here, so the article never carries it.
       */
      const snapshot = React.useCallback(() => {
        const root = surfaceRef.current
        // The editor and the code view are mutually exclusive, so on the code
        // tab this ref is null by design. The document string is then the only
        // authoritative copy — reading an empty DOM here is what truncated the
        // file once, so the fallback is deliberate and must stay.
        if (!root || !root.isConnected) return doc
        // Strip every editor-only decoration before reading the document, then
        // put it back so the user keeps seeing the same view.
        const restore = []
        for (const className of ['dsh-wechat-typeset-active', 'dsh-wechat-typeset-imgwrap']) {
          root.querySelectorAll(`.${className}`).forEach((node) => {
            node.classList.remove(className)
            restore.push([node, className])
          })
        }

        // The bare-text wrappers exist only for clicking; unwrap them so the
        // saved document keeps the author's original markup.
        const bareWrappers = Array.from(root.querySelectorAll('span[data-wechat-typeset-bare]'))
        const unwrappedParents = []
        bareWrappers.forEach((span) => {
          const parent = span.parentNode
          while (span.firstChild) parent.insertBefore(span.firstChild, span)
          parent.removeChild(span)
          unwrappedParents.push(parent)
        })

        let html = root.innerHTML

        // Re-wrap so the editor is unchanged for the next click.
        unwrappedParents.forEach((parent) => wrapBareRuns(parent))

        for (const [node, className] of restore) node.classList.add(className)
        // A class left alone on an element produces an empty attribute; drop it.
        return html.replace(/\s*class=""/g, '')
      }, [doc])

      const commit = React.useCallback(
        (nextDoc) => {
          setHistory((prev) => [...prev.slice(-99), doc])
          setFuture([])
          setDoc(nextDoc)
          setStatus('')
          // The document just changed; the selection box has to follow its new
          // size even before the next render measures it.
          setStyleVersion((v) => v + 1)
        },
        [doc],
      )

      const undo = React.useCallback(() => {
        setHistory((prev) => {
          if (prev.length === 0) return prev
          const last = prev[prev.length - 1]
          setFuture((f) => [doc, ...f])
          setDoc(last)
          setStyleDirty(false)
          setStatus('已撤销')
          return prev.slice(0, -1)
        })
      }, [doc])

      const redo = React.useCallback(() => {
        setFuture((prev) => {
          if (prev.length === 0) return prev
          const [head, ...rest] = prev
          setHistory((h) => [...h, doc])
          setDoc(head)
          setStyleDirty(false)
          setStatus('已重做')
          return rest
        })
      }, [doc])

      const save = React.useCallback(async () => {
        if (!dirty) return
        setSaving(true)
        try {
          // On the editor tab read the live DOM (so an uncommitted drag reaches
          // disk); on the code tab the editor is unmounted and `doc` is the only
          // copy — snapshot() handles both, but guard on a sane result too.
          const html = viewTab === 'preview' ? snapshot() : doc
          if (!html || html.length < 20) {
            setStatus('保存失败：内容为空，已中止')
            return
          }
          const response = await fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ html, file: openedFile }),
          })
          const result = await response.json().catch(() => ({}))
          if (!response.ok || !result?.ok) {
            setStatus(`保存失败：${result?.code ?? response.status} ${result?.message ?? ''}`)
            return
          }
          // The editor was saved from the live DOM, so `doc` must catch up in
          // the same step, or the deferred style edits would be lost by the
          // next document-driven rebuild.
          setDoc(html)
          setSavedDoc(html)
          setStyleDirty(false)
          setStatus(
            result.backup
              ? `已保存 · ${result.bytes ?? 0} 字节 · 旧版已备份`
              : `已保存 · ${result.bytes ?? 0} 字节`,
          )
        } catch (err) {
          setStatus('保存失败：' + String(err?.message ?? err))
        } finally {
          setSaving(false)
        }
      }, [doc, dirty, snapshot, openedFile, viewTab])

      // Load the file list first; opening a file is a separate step.
      React.useEffect(() => {
        let cancelled = false
        ;(async () => {
          try {
            const response = await fetch(`${FILES_ROUTE}?t=${Date.now()}`, { cache: 'no-store' })
            const result = await response.json()
            if (cancelled) return
            if (!result?.ok) throw new Error(result?.message ?? '读取失败')
            setFiles(result.files ?? [])
            setFolder(result.folder ?? '')
            setFilesError('')
            setPhase('list')
          } catch (err) {
            if (cancelled) return
            setFilesError(String(err?.message ?? err))
            setPhase('list')
          }
        })()
        return () => {
          cancelled = true
        }
      }, [])

      /** Reads one article and switches the editor to it. */
      const openFile = React.useCallback(async (name, force = false) => {
        if (!name) return
        if (!force && doc && doc !== savedDoc && name !== openedFile) {
          const ok = window.confirm?.('当前文件有未保存的修改，确定切换？')
          if (!ok) return
        }
        setPhase('loading')
        setError('')
        try {
          const response = await fetch(
            `${ROUTE}?file=${encodeURIComponent(name)}&t=${Date.now()}`,
            { cache: 'no-store' },
          )
          const result = await response.json()
          if (!result?.ok) throw new Error(result?.message ?? '读取失败')
          setDoc(result.html)
          setSavedDoc(result.html)
          setOpenedFile(name)
          // `name` may be an absolute path for a file imported from elsewhere;
          // the title should stay the file's own name either way.
          const shown = name.split(/[\\/]/).pop() || name
          setTitleText(shown.toLowerCase().endsWith('.html') ? shown.slice(0, -5) : shown)
          setHistory([])
          setFuture([])
          setSelectedPath('')
          setSelectedStyle({})
          setSelectedText('')
          setPhase('ready')
        } catch (err) {
          setError(String(err?.message ?? err))
          setPhase('error')
        }
      }, [doc, savedDoc, openedFile])

      /**
       * Re-reads the open file from disk.
       *
       * The editor holds a copy of the document taken at open time, so edits
       * made outside the plugin (by an assistant, by hand) are invisible until
       * the file is reopened. This does that without leaving the editor.
       *
       * Unsaved edits are never discarded silently: the user is asked first,
       * because reloading throws away the in-memory history too.
       */
      const reloadFile = React.useCallback(async () => {
        if (!openedFile) return
        if (doc && doc !== savedDoc) {
          const ok = window.confirm?.('有未保存的修改，重新加载会丢失它们。继续？')
          if (!ok) return
        }
        await openFile(openedFile, true)
        setHitInfo('已从磁盘重新加载')
      }, [openedFile, doc, savedDoc, openFile])

      /**
       * Runs a file-list action and refreshes the list.
       *
       * `params` carries the operation and the target name; the Host side does
       * the filesystem work (duplicate, reveal, trash, create).
       */
      const runAction = React.useCallback(
        async (params) => {
          try {
            const query = new URLSearchParams({ ...params, t: String(Date.now()) })
            const response = await fetch(`${ACTION_ROUTE}?${query}`, { cache: 'no-store' })
            const result = await response.json()
            if (!result?.ok) throw new Error(result?.message ?? '操作失败')
            // Reload the manifest so the list reflects the change.
            const listResponse = await fetch(`${FILES_ROUTE}?t=${Date.now()}`, { cache: 'no-store' })
            const listResult = await listResponse.json()
            if (listResult?.ok) {
              setFiles(listResult.files ?? [])
              setFolder(listResult.folder ?? '')
            }
            return result
          } catch (err) {
            setHitInfo(String(err?.message ?? err))
            return undefined
          }
        },
        [],
      )

      /**
       * Opens the import dialog and loads the folder's .html files.
       *
       * The list comes from the Host rather than an OS dialog: spawning a file
       * picker process trips endpoint protection and DSH's attack-surface
       * check, while listing a directory costs nothing and shows the files that
       * are actually importable.
       */
      /** Loads one directory into the import browser. An empty path lists drives. */
      const loadImportDir = React.useCallback(async (target) => {
        setImportError('')
        try {
          const query = new URLSearchParams({ do: 'browse', t: String(Date.now()) })
          if (target) query.set('path', target)
          const response = await fetch(`${ACTION_ROUTE}?${query}`, { cache: 'no-store' })
          const result = await response.json()
          if (!result?.ok) throw new Error(result?.message ?? '读取目录失败')
          setImportPath(result.path ?? '')
          setImportTyped(result.path ?? '')
          setImportParent(result.parent ?? '')
          setImportList(Array.isArray(result.files) ? result.files : [])
          setImportDirs(Array.isArray(result.dirs) ? result.dirs : [])
          if (result.root) setImportStart((prev) => prev || result.root)
        } catch (err) {
          setImportError(String(err?.message ?? err))
          setImportList([])
          setImportDirs([])
        }
      }, [])

      const openImport = React.useCallback(async () => {
        setImportOpen(true)
        // Opens in the article's own folder: the files the user most likely
        // wants are already there, and they can navigate away from it.
        await loadImportDir(importStart || '')
      }, [importStart, loadImportDir])

      const confirmImport = React.useCallback(
        async (file) => {
          setImportOpen(false)
          const result = await runAction({ do: 'import', path: file.path })
          if (result?.ok) setHitInfo(`已导入「${result.name}」`)
        },
        [runAction],
      )

      /** Returns to the file list. */
      const closeFile = React.useCallback(() => {
        if (doc && doc !== savedDoc && !window.confirm?.('有未保存的修改，确定返回列表？')) return
        setOpenedFile('')
        setTitleText('公众号排版')
        setPhase('list')
        setSelectedPath('')
        setSelectedStyle({})
        setSelectedText('')
      }, [doc, savedDoc])

      // Render the document into the surface whenever it changes.
      React.useEffect(() => {
        const root = surfaceRef.current
        if (!root || phase !== 'ready') return
        // Preserve scroll position across re-renders of the whole document.
        const scroll = wrapRef.current?.scrollTop ?? 0

        // Which element was selected, by its index among selectables. This must
        // be measured BEFORE the rebuild: afterwards the old node is detached and
        // indexOf would always report -1.
        const previousAll = Array.from(root.querySelectorAll(SELECTABLE))
        const previousSelected = selectedPathRef.current ? elementOf(selectedPathRef.current) : undefined
        const previousIndex = previousSelected ? previousAll.indexOf(previousSelected) : -1

        root.innerHTML = doc
        // Tag every selectable target right after the DOM is rebuilt: the
        // whole document is re-created here, so any marker from a previous
        // pass would be gone by now.
        // Register every selectable node in the in-memory maps. Nothing is
        // written to the DOM, so root.innerHTML stays free of editor ids.
        // Re-register every selectable node, then restore the selection by index
        // so the panel keeps editing the same element after the rebuild.
        // Wrap bare text runs so each part of a heading is separately clickable.
        root.querySelectorAll('h1, h2, p').forEach((heading) => wrapBareRuns(heading))

        byId.clear()
        const fresh = Array.from(root.querySelectorAll(SELECTABLE))
        fresh.forEach((el) => {
          tagElement(el)
        })

        // A structural edit supplies its own target index; otherwise fall back
        // to where the selection used to be.
        const hint = restoreHintRef.current
        restoreHintRef.current = null
        const targetIndex = hint && hint.index >= 0 ? hint.index : previousIndex

        if (targetIndex >= 0 && fresh[targetIndex]) {
          const revived = byElement.get(fresh[targetIndex])
          if (revived && revived !== selectedPathRef.current) {
            setSelectedPath(revived)
          }
        }


        // Image wrappers must not swallow clicks meant for the image inside.
        // This is expressed as a page-level CSS rule keyed on a class added at
        // render time, never as an inline style: inline styles would be captured
        // by innerHTML and shipped inside the article.
        root.querySelectorAll('section, td, span').forEach((el) => {
          const img = el.querySelector('img')
          if (!img) return
          if ((el.textContent ?? '').trim().length > 0) return
          el.classList.add('dsh-wechat-typeset-imgwrap')
        })
        if (wrapRef.current) wrapRef.current.scrollTop = scroll
        // The editor div is unmounted on the code tab, so returning to it creates
        // a fresh, empty node. Re-running on viewTab change refills it; without
        // this the editor comes back blank.
      }, [doc, phase, viewTab])

      // Bring the selected element into view.
      //
      // Separate from the measuring effect on purpose: measuring also runs on
      // scroll and resize, and scrolling from there would fight the user's own
      // scrolling. This one depends only on the selection, so it fires once per
      // selection change.
      React.useEffect(() => {
        if (!selectedPath || phase !== 'ready') return
        const wrap = wrapRef.current
        const el = elementOf(selectedPath)
        if (!wrap || !el || !el.isConnected) return

        const elRect = el.getBoundingClientRect()
        const wrapRect = wrap.getBoundingClientRect()
        // Padding of the scroll container, so the target does not land flush
        // against the edge.
        const PAD = 24

        const above = elRect.top - wrapRect.top - PAD
        const below = elRect.bottom - wrapRect.bottom + PAD

        // Only scroll when the element is actually outside the visible area;
        // otherwise a tall selection would jerk the view on every click.
        if (above < 0) {
          wrap.scrollTop += above
        } else if (below > 0) {
          wrap.scrollTop += below
        }
      }, [selectedPath, phase, doc])

      // Track the selected element's margin box in screen coordinates.
      //
      // The highlight must enclose the margins, but `outline` and `border` stop
      // at the border box, so a wrapper element cannot show them. Measuring the
      // element and expanding by its computed margins gives the box the user
      // expects, drawn afterwards as an overlay.
      React.useLayoutEffect(() => {
        const measure = () => {
          const root = surfaceRef.current
          const wrap = wrapRef.current
          if (!root || !wrap || !selectedPath || phase !== 'ready') {
            setSelRect(null)
            return
          }
          const el = elementOf(selectedPath)
          if (!el || !el.isConnected) {
            // Right after a structural edit the selection may not have been
            // restored yet; clear the box only if it is still missing next
            // frame, so the handle does not blink out and come back.
            window.requestAnimationFrame(() => {
              const later = selectedPathRef.current ? elementOf(selectedPathRef.current) : undefined
              if (!later || !later.isConnected) setSelRect(null)
            })
            return
          }
          const r = el.getBoundingClientRect()
          const cs = window.getComputedStyle(el)
          // Negative margins are a WeChat typesetting idiom: the numbered badge
          // and the section headings pull themselves out by -10px. The element's
          // own rect already includes that visual shift, so expanding the box by
          // a negative margin pushes the highlight off the element instead of
          // onto it — measured exactly -10px on those three elements while every
          // plain block lined up. Clamp the contribution to zero: positive
          // margins still get enclosed, negative ones add nothing.
          const nonNegative = (v) => (Number.isFinite(v) && v > 0 ? v : 0)
          const ownStyle = readStyleMap(el.getAttribute('style'))
          // getComputedStyle resolves `auto` to the pixels it took up (measured:
          // 176px), so the computed value cannot be used to detect it — adding
          // those pixels made the highlight balloon past the picture. The
          // declared value from the style attribute is the only reliable
          // indicator, so autos are read from there and contribute nothing.
          const autoMetal = (prop, computed) =>
            ownStyle[prop] === 'auto' ? 0 : Number.parseFloat(computed) || 0
          const ml = nonNegative(autoMetal('margin-left', cs.marginLeft))
          const mr = nonNegative(autoMetal('margin-right', cs.marginRight))
          const mt = nonNegative(Number.parseFloat(cs.marginTop) || 0)
          const mb = nonNegative(Number.parseFloat(cs.marginBottom) || 0)
          // Measured against the surface, which is the overlay's offset parent:
          // both move together when the pane scrolls, so no scroll offset is
          // needed and the box stays glued to the element.
          const sr = stageRef.current?.getBoundingClientRect() ?? root.getBoundingClientRect()
          setSelRect({
            left: r.left - sr.left - ml,
            top: r.top - sr.top - mt,
            width: r.width + ml + mr,
            height: r.height + mt + mb,
          })
        }
        measure()
        // Re-measure when the pane resizes or the editor scrolls.
        const wrap = wrapRef.current
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
        const root = surfaceRef.current
        if (observer && root) observer.observe(root)
        wrap?.addEventListener('scroll', measure, { passive: true })
        window.addEventListener('resize', measure)
        return () => {
          observer?.disconnect()
          wrap?.removeEventListener('scroll', measure)
          window.removeEventListener('resize', measure)
        }
      }, [selectedPath, doc, phase, viewTab, styleVersion])

      /** Reads the selected element's current state into the panel. */
      const refreshSelection = React.useCallback(() => {
        const root = surfaceRef.current
        if (!root || !selectedPath) return
        const el = elementOf(selectedPath)
        if (!el) return
        setSelectedTag(el.tagName.toLowerCase())
        const style = readEffectiveStyle(el)
        // An image inherits alignment from its wrapper, so show the wrapper's
        // value; otherwise the control would always read "left".
        if (el.tagName === 'IMG' && el.parentElement) {
          style['text-align'] = readEffectiveStyle(el.parentElement)['text-align'] ?? style['text-align']
        }
        setSelectedStyle(style)
        // Collapse the source's indentation: the raw textContent of a wrapper
        // carries newlines and tabs that the user did not type and cannot use.
        setSelectedText(readEditableText(el))
        // Show a percentage whatever the source wrote, so the slider and the
        // text box agree. A pixel width is converted against the wrapper.
        if (el.tagName === 'IMG') {
          const rawWidth = style['width'] || el.getAttribute('width') || ''
          let shown = ''
          if (/%$/.test(rawWidth)) {
            shown = `${Math.round(Number.parseFloat(rawWidth))}%`
          } else if (/\d/.test(rawWidth)) {
            const parent = el.parentElement
            const parentWidth = parent?.getBoundingClientRect?.().width ?? 0
            const px = Number.parseFloat(rawWidth)
            if (parentWidth > 0 && Number.isFinite(px)) {
              shown = `${Math.round(Math.max(1, Math.min(100, (px / parentWidth) * 100)))}%`
            }
          }
          setImgWidth(shown)
        } else {
          setImgWidth('')
        }
      }, [selectedPath])

      // Read computed styles only when the selection changes. Reading them on
      // every document change forces a layout per keystroke.
      React.useEffect(() => {
        refreshSelection()
      }, [refreshSelection])

      // The selection ring is a page-level rule keyed on an attribute, so it
      // lives outside the editor DOM: root.innerHTML can never capture it and
      // exporting the article never carries it.
      React.useEffect(() => {
        const styleEl = document.createElement('style')
        styleEl.setAttribute('data-dsh-wechat-typeset-ui', '')
        styleEl.textContent = [
          // Selection overlay: a soft blue veil over the element's margin box that
          // breathes, plus a dashed edge so the extent stays readable while the
          // fill is at its faintest.
          '.dsh-wechat-typeset-sel{position:absolute;pointer-events:none;box-sizing:border-box;'
          + 'border:2px solid #247bbf;'
          + 'border-radius:2px;'
          + 'box-shadow:0 0 0 1px #ffffff,0 0 0 3px rgba(36,123,191,.45),0 0 14px rgba(36,123,191,.55);'
          + 'background:linear-gradient(135deg,rgba(36,123,191,.18),rgba(36,123,191,.42));'
          + 'animation:dsh-wechat-typeset-breathe 1.4s ease-in-out infinite;}'
          + '@keyframes dsh-wechat-typeset-breathe{0%,100%{opacity:.55}50%{opacity:1}}'
          + '@media (prefers-reduced-motion: reduce){.dsh-wechat-typeset-sel{animation:none;opacity:.9}}',
          // A wrapper holding only an image lets clicks reach the image.
          '.dsh-wechat-typeset-imgwrap{pointer-events:none;}',
          '.dsh-wechat-typeset-imgwrap img{pointer-events:auto;cursor:pointer;}',
          '[data-wechat-typeset-root] img{cursor:pointer;}',
          // Native controls inside the dark context menu: a select and a colour
          // swatch otherwise paint with the platform's light colours and vanish.
          '.dsh-wechat-typeset-menu select,.dsh-wechat-typeset-menu input,.dsh-wechat-typeset-menu textarea{color:#d2d7de;}',
          '.dsh-wechat-typeset-menu select option{background:#22262d;color:#d2d7de;}',
          '.dsh-wechat-typeset-menu input[type="color"]{background:transparent;}',
          '.dsh-wechat-typeset-menu ::placeholder{color:#6b727c;}',
          '.dsh-wechat-typeset-menu button:hover{background:rgba(255,255,255,0.08);}',
          '.dsh-wechat-typeset-menu::-webkit-scrollbar{width:8px;}',
          '.dsh-wechat-typeset-menu::-webkit-scrollbar-thumb{background:#4d545e;border-radius:4px;}',
          '.dsh-wechat-typeset-menu::-webkit-scrollbar-track{background:transparent;}',
          '.dsh-wechat-typeset-codeLayer::-webkit-scrollbar{display:none;}',
          // The textarea carries the real scrolling, but a visible scrollbar
          // narrows its content box while the colour layer has none — the two
          // then wrap at different columns and every highlight drifts out of
          // alignment with the text. Hide it the same way on both layers.
          '.dsh-wechat-typeset-codeBox::-webkit-scrollbar{display:none;}',
          '@keyframes dsh-code-breathe{0%,100%{background:rgba(36,123,191,0.20)}'
          + '50%{background:rgba(36,123,191,0.45)}}',
          '@keyframes dsh-wechat-typeset-flash{0%{background:rgba(36,123,191,0)}'
          + '20%{background:rgba(36,123,191,0.24);color:#247bbf;font-weight:600}'
          + '65%{background:rgba(36,123,191,0.10);color:#247bbf}'
          + '100%{background:rgba(36,123,191,0);font-weight:400}}'
          + '.dsh-wechat-typeset-status-flash{animation:dsh-wechat-typeset-flash 1.5s ease-out}',
        ].join('')
        document.head.appendChild(styleEl)
        return () => {
          styleEl.remove()
        }
      }, [])

      // Selection: click any element inside the editor.
      React.useEffect(() => {
        const root = surfaceRef.current
        if (!root || phase !== 'ready') return undefined

        const onClick = (event) => {
          // Move mode owns the editor: a click must not retarget the selection
          // while the user is placing an element.
          if (moveModeRef.current) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
          const target = event.target
          if (!target || !(target instanceof HTMLElement)) return

          // Pick the innermost tagged element under the cursor: a click on an
          // <img> inside a tagged <section> must select the image, not the
          // section. Walk up from the target and take the first tag found.
          // Walk up until a registered element is found.
          let el = target
          while (el && el !== root && !byElement.has(el)) el = el.parentElement
          if (!el || el === root || !byElement.has(el)) return
          // Never hand back an auto wrapper.
          if (el.hasAttribute?.('data-wechat-typeset-bare')) el = el.parentElement ?? el

          // The auto-wrapping spans that make bare text clickable are removed
          // again when the document is saved, so styling one would be lost.
          // Selecting its block-level parent is what the user actually means.
          const isBare = (node) => node instanceof HTMLElement && node.hasAttribute('data-wechat-typeset-bare')

          // When the target is itself tagged, prefer it over any ancestor.
          if (byElement.has(target)) el = isBare(target) ? target.parentElement ?? target : target
          else {
            // The click landed on an untagged inner node (a wrapper span, a
            // <strong>, an overlay). Take the deepest tagged element whose
            // subtree contains the target, which is the element the user aimed
            // at rather than the container around it.
            const candidates = Array.from(el.querySelectorAll(SELECTABLE)).filter((node) => byElement.has(node))
            const deeper = candidates
              .filter((node) => node.contains(target) && node !== el)
              .pop()
            if (deeper) el = deeper
          }

          event.preventDefault()
          event.stopPropagation()

          // Record what the pointer actually landed on, so a miss is visible
          // without DevTools.
          const t = target
          const tagName = (t.tagName ?? '?').toLowerCase()
          const hasMarker = byElement.has(t) ? '有标记' : '无标记'
          const pickedTag = (el.tagName ?? '?').toLowerCase()
          const pickedMarker = byElement.get(el) ?? ''
          setHitInfo(`点到 <${tagName}> ${hasMarker} → 选中 <${pickedTag}> ${pickedMarker}`)

          // A clicked container is selected as itself. Drilling into its first
          // text run was an earlier workaround for text edits destroying the
          // child markup; `writeEditableText` already preserves that, and the
          // drilling made painted boxes — the numbered squares, the status bar —
          // impossible to select at all.

          // Selection is shown with an attribute, never with inline style:
          // the document is re-read from root.innerHTML on every commit, so
          // writing el.style.outline would bake a debug outline into the
          // article and ship it to the editor.
          root.querySelectorAll('.dsh-wechat-typeset-active').forEach((node) => {
            node.classList.remove('dsh-wechat-typeset-active')
          })
          el.classList.add('dsh-wechat-typeset-active')
          setSelectedPath(byElement.get(el) ?? '')
          // Take focus so the arrow keys act on this selection straight away.
          wrapRef.current?.focus?.({ preventScroll: true })
        }

        // Right click opens the properties menu for whatever is ALREADY
        // selected. It deliberately does not change the selection: the highlight
        // is the single source of truth for "what am I editing", and letting a
        // right click move it meant a stray right click silently retargeted the
        // panel.
        const onContextMenu = (event) => {
          event.preventDefault()
          if (moveModeRef.current) return
          // Read the ref, not the state: this handler is bound once per document
          // render, so the captured `selectedPath` would be stale.
          const path = selectedPathRef.current
          const el = path ? elementOf(path) : undefined
          if (!el) {
            setHitInfo('先左键选中一个元素，再右键打开属性')
            return
          }
          setMenu({
            x: event.clientX,
            y: event.clientY,
            tag: el.tagName.toLowerCase(),
            path,
          })
        }

        root.addEventListener('click', onClick, true)
        root.addEventListener('contextmenu', onContextMenu)
        return () => {
          root.removeEventListener('click', onClick, true)
          root.removeEventListener('contextmenu', onContextMenu)
        }
      }, [phase, doc])

      /**
       * Walks the selection through the document with the arrow keys.
       *
       * - up: the parent — one level out.
       * - down: the first editable child — one level in.
       * - left / right: the previous or next sibling at the same depth.
       *
       * Every hop just changes the selection; nothing is moved or written. The
       * element that is actually moved uses the right-click menu instead, so the
       * two gestures cannot be confused.
       */
      const navigateSelection = React.useCallback(
        (direction) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return
          const el = elementOf(selectedPath)
          if (!el) return

          const nearest = (node, step) => {
            let cur = node
            while (cur && cur !== root && !byElement.has(cur)) cur = step(cur)
            return cur && cur !== root && byElement.has(cur) ? cur : undefined
          }

          if (direction === 'up') {
            const parent = nearest(el.parentElement, (n) => n.parentElement)
            if (!parent) {
              setHitInfo('已经是最外层了')
              return
            }
            setSelectedPath(byElement.get(parent) ?? '')
            return
          }

          if (direction === 'down') {
            const child = Array.from(el.querySelectorAll(SELECTABLE)).find((n) => byElement.has(n))
            if (!child) {
              setHitInfo('已经是最里层，没有再下一级')
              return
            }
            setSelectedPath(byElement.get(child) ?? '')
            return
          }

          // Same depth: step through siblings, wrapping around the parent's
          // children so a whole row can be cycled.
          const parent = el.parentElement
          if (!parent) return
          const siblings = Array.from(parent.querySelectorAll(SELECTABLE)).filter(
            (n) => n.parentElement === parent && byElement.has(n),
          )
          if (siblings.length < 2) {
            setHitInfo('这一层只有这一个元素')
            return
          }
          const at = siblings.indexOf(el)
          if (at < 0) return
          const nextAt = direction === 'left' ? at - 1 : at + 1
          const wrapped = nextAt < 0 ? siblings.length - 1 : nextAt >= siblings.length ? 0 : nextAt
          setSelectedPath(byElement.get(siblings[wrapped]) ?? '')
        },
        [selectedPath],
      )

      /**
       * Finds the element with the given editor id inside a detached clone.
       *
       * Ids live in a WeakMap keyed by live nodes, so a clone has none. The
       * element is located by its ordinal among selectables, which is stable
       * between the live tree and a clone of it.
       */
      const findById = (scope, id) => {
        if (!id) return null
        const liveRoot = surfaceRef.current
        if (!liveRoot) return null
        const liveEl = elementOf(id)
        if (!liveEl) return null
        const index = Array.from(liveRoot.querySelectorAll(SELECTABLE)).indexOf(liveEl)
        if (index < 0) return null
        return Array.from(scope.querySelectorAll(SELECTABLE))[index] ?? null
      }

      /**
       * Works out where a dragged element should be inserted.
       *
       * Walks the deepest element under the pointer, then compares the pointer
       * with its midpoint: above means "insert before", below means "insert
       * after". Because the candidate is the deepest hit target, dragging into
       * another section naturally offers that section's children — which is what
       * makes the move cross parents.
       *
       * A container that already holds the dragged element is skipped: dropping
       * a node inside its own subtree would detach it from the document.
       */
      const computeDropTarget = React.useCallback(
        (clientX, clientY) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return null
          const dragged = elementOf(selectedPath)
          if (!dragged) {
            setHitInfo('放置失败：找不到被拖元素')
            return
          }

          // The element under the pointer that can receive children.
          const stack = document.elementsFromPoint(clientX, clientY)
          let host = null
          for (const node of stack) {
            if (!(node instanceof HTMLElement)) continue
            if (node === dragged || dragged.contains(node)) continue
            if (!root.contains(node)) continue
            let cur = node
            while (cur && cur !== root && !byElement.has(cur)) cur = cur.parentElement
            if (!cur || cur === root) continue
            if (cur === dragged || dragged.contains(cur)) continue
            host = cur
            break
          }
          if (!host) return null

          // Decide before/after against the candidate's own midpoint.
          const rect = host.getBoundingClientRect()
          const after = clientY > rect.top + rect.height / 2

          // The insertion happens as a sibling of the hit element, so the
          // receiving container is that element's PARENT. Using the hit element
          // itself as the parent was the bug: the anchor then never shared a
          // parent with it, and every drop was rejected.
          let beforeNode = after ? host.nextElementSibling : host
          if (beforeNode === dragged) beforeNode = after ? dragged.nextElementSibling : dragged

          // Skip neighbours that are not selectable, including the dragged node.
          while (beforeNode && (beforeNode === dragged || !byElement.has(beforeNode))) {
            beforeNode = beforeNode.nextElementSibling
          }

          const parent = beforeNode ? beforeNode.parentElement : host.parentElement
          if (!parent || !byElement.has(parent)) return null
          const parentId = byElement.get(parent)
          const beforeId = beforeNode ? byElement.get(beforeNode) ?? '' : ''
          if (!parentId) return null

          // Anchor the indicator at the host's top or bottom edge.
          const wrapRect = wrapRef.current?.getBoundingClientRect()
          const surfaceRect = surfaceRef.current?.getBoundingClientRect()
          if (!wrapRect || !surfaceRect) return null
          const y = (after ? rect.bottom : rect.top) - surfaceRect.top
          const x = rect.left - surfaceRect.left

          return { parentId, beforeId, after, top: y, left: x, width: rect.width }
        },
        [selectedPath],
      )

      /**
       * Moves the dragged element to a computed insertion point.
       *
       * The move is applied to a clone and committed as a string, so it is one
       * ordinary edit: undo restores the previous position exactly.
       */
      const applyDropTarget = React.useCallback(
        (drop) => {
          const root = surfaceRef.current
          if (!root || !selectedPath || !drop) {
            setHitInfo('放置失败：缺少上下文')
            return
          }
          const dragged = elementOf(selectedPath)
          if (!dragged) return

          const wrapper = root.cloneNode(true)
          const liveAll = Array.from(root.querySelectorAll(SELECTABLE))
          const draggedIndex = liveAll.indexOf(dragged)
          if (draggedIndex < 0) {
            setHitInfo('放置失败：元素序号丢失')
            return
          }
          const cloneDragged = Array.from(wrapper.querySelectorAll(SELECTABLE))[draggedIndex]
          if (!cloneDragged) {
            setHitInfo('放置失败：克隆树里找不到元素')
            return
          }

          const cloneParent = findById(wrapper, drop.parentId)
          if (!cloneParent) {
            setHitInfo('放置失败：找不到目标容器')
            return
          }
          // Refuse a move into the element's own subtree.
          if (cloneParent === cloneDragged || cloneDragged.contains(cloneParent)) {
            setHitInfo('不能把元素放进它自己里面')
            return
          }

          // The anchor may be gone or may sit under a different parent by the
          // time the drop lands (the tree was rebuilt between computing the
          // point and applying it). Rather than refusing the move, fall back to
          // appending at the end of the intended container — that still puts the
          // element where the user dropped it.
          let cloneBefore = drop.beforeId ? findById(wrapper, drop.beforeId) : null
          if (cloneBefore && cloneBefore.parentElement !== cloneParent) cloneBefore = null

          // Never use the dragged node as its own anchor.
          if (cloneBefore === cloneDragged) cloneBefore = null
          cloneParent.insertBefore(cloneDragged, cloneBefore ?? null)

          // The element keeps its identity but changes ordinal; remember where it
          // now sits so the render effect re-selects it after the rebuild.
          const movedAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
          restoreHintRef.current = { index: movedAll.indexOf(cloneDragged), from: 'drop' }

          commit(wrapper.innerHTML)
          setHitInfo(drop.after ? '已移动到此位置之后' : '已移动到此位置之前')
        },
        [selectedPath, commit],
      )

      /**
       * Moves the selected element one sibling up or down.
       *
       * This is how a placeholder is placed: insert it anywhere, then nudge it
       * with the arrow keys until it sits between the right two blocks. The move
       * is performed on the document string via a clone, so the result is an
       * ordinary edit and undo restores the original order exactly.
       */
      const moveSelected = React.useCallback(
        (direction) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return
          const el = elementOf(selectedPath)
          if (!el || !el.parentElement) return

          const parent = el.parentElement
          const siblings = Array.from(parent.children)
          const at = siblings.indexOf(el)
          const target = direction === 'up' ? at - 1 : at + 1
          if (target < 0 || target >= siblings.length) {
            setHitInfo(direction === 'up' ? '已经是最上面了' : '已经是最下面了')
            return
          }

          // Work on a clone so the live DOM is untouched until the string is
          // committed; the moved element is re-found by position.
          const wrapper = root.cloneNode(true)
          const liveAll = Array.from(root.querySelectorAll(SELECTABLE))
          const indexOfTarget = liveAll.indexOf(el)
          if (indexOfTarget < 0) return
          const cloneAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
          const cloneEl = cloneAll[indexOfTarget]
          if (!cloneEl || !cloneEl.parentElement) return

          const cloneSiblings = Array.from(cloneEl.parentElement.children)
          const cloneAt = cloneSiblings.indexOf(cloneEl)
          const cloneTarget = cloneSiblings[cloneAt + (direction === 'up' ? -1 : 1)]
          if (!cloneTarget) return

          if (direction === 'up') {
            cloneEl.parentElement.insertBefore(cloneEl, cloneTarget)
          } else {
            cloneEl.parentElement.insertBefore(cloneTarget, cloneEl)
          }

          // The moved element keeps its identity but changes ordinal. Record
          // where it now sits, so the render effect re-selects IT rather than
          // whatever took over its previous slot.
          const movedAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
          restoreHintRef.current = { index: movedAll.indexOf(cloneEl), from: 'move' }

          commit(wrapper.innerHTML)
          setHitInfo(direction === 'up' ? '已上移一格' : '已下移一格')
        },
        [selectedPath, commit],
      )

      /**
       * Removes the selected element.
       *
       * The removal is serialised into the document string like every other
       * edit, so undo restores the element exactly — markup, classes and all —
       * rather than depending on the live DOM still holding it.
       */
      const removeElement = React.useCallback(() => {
        const root = surfaceRef.current
        if (!root || !selectedPath) return
        const el = elementOf(selectedPath)
        if (!el || !root.contains(el)) return

        // Refuse to remove the editor root itself.
        if (el === root) return

        const wrapper = root.cloneNode(true)
        const liveAll = Array.from(root.querySelectorAll(SELECTABLE))
        const indexOfTarget = liveAll.indexOf(el)
        if (indexOfTarget < 0) return
        const cloneAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
        const cloneTarget = cloneAll[indexOfTarget]
        if (!cloneTarget || cloneTarget === wrapper) return

        const label = (cloneTarget.textContent ?? '').trim().slice(0, 16) || '<' + cloneTarget.tagName.toLowerCase() + '>'
        cloneTarget.remove()

        // Sweep up wrappers left empty by the removal. A wrapper that still has
        // a background, padding or a border is kept: it may be a deliberate
        // coloured bar or spacer, not a leftover shell.
        const isDecorative = (node) => {
          const style = (node.getAttribute('style') ?? '').toLowerCase()
          return /background|border|padding:[^0]/.test(style)
        }
        let cleaned = 0
        let guard = 0
        for (;;) {
          if (guard++ > 20) break
          const empties = Array.from(wrapper.querySelectorAll('section, td, span')).filter((node) => {
            if (isDecorative(node)) return false
            if (node.querySelector('img')) return false
            return (node.textContent ?? '').trim() === '' && node.querySelector('section, td, p, h1, h2') === null
          })
          if (empties.length === 0) break
          for (const node of empties) {
            node.remove()
            cleaned += 1
          }
        }

        const nextDoc = wrapper.innerHTML

        // Cancel any pending restore: the element is gone, and the render
        // effect would otherwise re-select whatever moved into its slot.
        restoreHintRef.current = { index: -1, from: 'delete' }
        selectedPathRef.current = ''
        setSelectedPath('')
        setSelectedStyle({})
        setSelectedText('')
        commit(nextDoc)
        setHitInfo(
          `已删除「${label}」${cleaned > 0 ? `，连带清理 ${cleaned} 个空容器` : ''} · Ctrl+Z 可撤销`,
        )
      }, [selectedPath, commit])

      // Drag lifecycle: follow the pointer, then commit on release.
      React.useEffect(() => {
        if (!drag?.active) return undefined

        const onMove = (event) => {
          const drop = computeDropTarget(event.clientX, event.clientY)
          dropRef.current = drop
          setDrag((prev) => (prev?.active ? { ...prev, drop } : prev))
        }
        const onUp = () => {
          // Read the drop target from a ref, not from a state updater: the
          // updater receives the value from the render that created it, and the
          // last mousemove may not have landed yet. Running a side effect inside
          // an updater is also what React warns about.
          if (dropRef.current) applyDropTarget(dropRef.current)
          setDrag(null)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setDrag(null)
        }

        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
        window.addEventListener('keydown', onKey)
        // A drag must not paint a text selection while the pointer sweeps.
        const prevCursor = document.body.style.cursor
        const prevSelect = document.body.style.userSelect
        document.body.style.cursor = 'grabbing'
        document.body.style.userSelect = 'none'

        return () => {
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
          window.removeEventListener('keydown', onKey)
          document.body.style.cursor = prevCursor
          document.body.style.userSelect = prevSelect
        }
      }, [drag?.active, computeDropTarget, applyDropTarget])

      // Escape closes the menu. Outside presses and page scrolling are handled
      // by the overlay itself; no window-level listeners are needed any more.
      React.useEffect(() => {
        if (!menu) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') setMenu(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [menu])

      // Keyboard: undo/redo/modify only while the editor has focus.
      React.useEffect(() => {
        const onKey = (event) => {
          const wrap = wrapRef.current
          if (!wrap) return
          const active = document.activeElement
          if (!active || !wrap.contains(active)) return

          // Escape leaves move mode; it is the only way out besides 保存位置.
          if (event.key === 'Escape' && moveModeRef.current) {
            event.preventDefault()
            setMoveMode(false)
            setHitInfo('已退出移动模式')
            return
          }

          // Arrow keys move the selection around; they do not move elements.
          // Up/down walk the nesting (parent, first child), left/right step
          // between siblings at the same depth. Reordering the document itself
          // lives in the right-click menu, so a stray arrow can never rearrange
          // the article.
          const tagName = (active.tagName ?? '').toLowerCase()
          const typing =
            tagName === 'input' || tagName === 'textarea' || tagName === 'select' || active.isContentEditable
          if (!typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const arrows = {
              ArrowUp: 'up',
              ArrowDown: 'down',
              ArrowLeft: 'left',
              ArrowRight: 'right',
            }
            const direction = arrows[event.key]
            if (direction) {
              event.preventDefault()
              // Navigation is off in move mode: the editor answers drags only.
              if (!moveModeRef.current) navigateSelection(direction)
              return
            }
          }

          const mod = event.ctrlKey || event.metaKey
          if (!mod) return
          const key = event.key.toLowerCase()
          if (key === 'z' && !event.shiftKey) {
            event.preventDefault()
            undo()
          } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
            event.preventDefault()
            redo()
          } else if (key === 's') {
            event.preventDefault()
            void save()
          } else if (key === 'delete' || key === 'backspace') {
            // Only when the focus is on the editor surface, never inside a text
            // field: Backspace there must delete characters, not elements.
            const tag = (document.activeElement?.tagName ?? '').toLowerCase()
            const typing = tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable
            if (typing) return
            if (!selectedPath) return
            event.preventDefault()
            removeElement()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [undo, redo, save, removeElement, selectedPath, moveSelected, navigateSelection])

      /** Applies one style property to the selected element and records history. */
      /**
       * Applies one style property to the selected element.
       *
       * record decides whether this becomes an undo step. Dragging a colour
       * picker fires dozens of changes per second, and snapshotting a 39 KB
       * document on every one of them is what made colour editing stutter, so
       * live drags only touch the DOM and commit once on release.
       */
      const applyStyle = React.useCallback(
        (key, value, record = true) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return
          const el = elementOf(selectedPath)
          if (!el) return

          // Aligning an image depends on how it is laid out.
          //   display:block  — text-align does nothing; centring means
          //                    `margin-left/right: auto` on the image itself.
          //                    This is what placeholder images use, and it was
          //                    the reason "centre" appeared to do nothing.
          //   inline         — text-align has to go on the containing block.
          const isImage = el.tagName === 'IMG'
          // `window.` is required: getComputedStyle is not a bare global in this
          // module scope, and calling it unqualified threw, aborting the whole
          // handler — which is why the click appeared to do nothing.
          const imageDisplay = isImage ? window.getComputedStyle(el).display : ''
          const imageIsBlock = imageDisplay === 'block' || imageDisplay === 'flex'
          const target = isImage && !imageIsBlock ? el.parentElement ?? el : el

          const next = { ...readStyleMap(target.getAttribute('style')) }
          if (key === 'text-align' && imageIsBlock) {
            // A block image is centred with auto side margins, not text-align.
            // Clearing it removes the auto margins so the image returns to
            // its default flow.
            if (value === 'center') {
              next['margin-left'] = 'auto'
              next['margin-right'] = 'auto'
            } else if (value === '') {
              delete next['margin-left']
              delete next['margin-right']
            } else {
              // left / right: pin one side, let the other take the slack.
              next['margin-left'] = value === 'right' ? 'auto' : '0'
              next['margin-right'] = value === 'left' ? 'auto' : '0'
            }
          } else if (value === '') {
            delete next[key]
          } else {
            const rawValue = String(value).trim()
            // Only length-like properties get a px suffix. Bare numbers on
            // font-weight, opacity, line-height, z-index and the like are
            // unitless by definition — appending "px" made them invalid values
            // that the browser silently dropped, which looked like "nothing
            // happened".
            const UNITLESS = new Set([
              'font-weight',
              'line-height',
              'opacity',
              'z-index',
              'flex-grow',
              'flex-shrink',
              'order',
              'zoom',
              'letter-spacing',
            ])
            const isBareNumber = /^-?\d+(\.\d+)?$/.test(rawValue)
            if (isBareNumber && rawValue !== '0' && !UNITLESS.has(key)) {
              next[key] = `${rawValue}px`
            } else {
              next[key] = rawValue
            }
          }
          target.setAttribute('style', styleToString(next))
          // Ask the overlay to re-measure: the element just moved or resized.
          setStyleVersion((v) => v + 1)
          if (record) {
            setSelectedStyle(next)
            // Only the history is recorded here; `doc` is refreshed on the next
            // structural change. Writing `doc` now would rebuild the editor —
            // and with it the menu the control lives in, which made every
            // property change blink.
            setHistory((prev) => [...prev.slice(-99), snapshot()])
            setFuture([])
            setStatus('')
            setStyleDirty(true)
          } else {
            // Live typing/dragging skips history on purpose, but the document is
            // already changed — without this the save button stayed grey and a
            // refresh discarded the edit, because nothing marked it unsaved.
            setStyleDirty(true)
            // The element's size may have changed; re-measure the selection box.
            setStyleVersion((v) => v + 1)
          }
          // On a live drag nothing else happens: no state update, no doc
          // snapshot, no re-render. A 39 KB document rebuilt per mouse move is
          // what made colour dragging crawl.
        },
        [selectedPath, commit, snapshot],
      )

      /**
       * Inserts a placeholder image right after the selected element.
       *
       * The placeholder is a real <img>, so it is selected, resized and
       * replaced exactly like any other picture: swapping the address in the
       * panel turns it into the final artwork.
       */
      /**
       * Which size preset the next placeholder gets.
       *
       * `width` is a percentage so the image tracks the column; `ratio` sets the
       * height so a placeholder of a known shape does not jump when the artwork
       * replaces it.
       */
      const [placeholderPreset, setPlaceholderPreset] = React.useState('wide')
      // Whether the insert menu is unfolded in the toolbar.
      const [insertOpen, setInsertOpen] = React.useState(false)
      // Viewport position of the insert button, captured on click.
      const [insertAnchor, setInsertAnchor] = React.useState(null)

      // Close the insert menu on any outside click or on Escape, the way a
      // native dropdown would. Bound only while it is open.
      React.useEffect(() => {
        if (!insertOpen) return undefined
        const onDown = (event) => {
          const target = event.target
          if (target instanceof Element && target.closest('[data-dsh-insert-menu]')) return
          setInsertOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setInsertOpen(false)
        }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [insertOpen])

      // `ratio` is written as a CSS aspect-ratio value. An earlier version set
      // `height: 56.25%`, but a percentage height resolves against the parent's
      // HEIGHT — which is auto here — so it was dropped and every preset fell
      // back to the image's own 16:9 shape. aspect-ratio is relative to width,
      // which is what these presets mean.
      const PLACEHOLDER_PRESETS = {
        wide: { label: '满宽 16:9', width: '100%', ratio: '16 / 9' },
        square: { label: '方形 1:1', width: '100%', ratio: '1 / 1' },
        portrait: { label: '竖图 3:4', width: '100%', ratio: '3 / 4' },
        half: { label: '半宽 16:9', width: '50%', ratio: '16 / 9' },
      }

      const insertPlaceholder = React.useCallback((presetKey) => {
        const root = surfaceRef.current
        if (!root || !selectedPath) return
        const el = elementOf(selectedPath)
        if (!el) return

        // A pure-CSS placeholder rather than an <img src="data:...">.
        //
        // The data-URL image never survived the trip into the WeChat editor: it
        // strips inline image data, so the placeholder arrived as nothing at
        // all. A styled <section> is just markup and styling, which every
        // editor keeps, and it costs a few hundred bytes instead of 14 KB.
        //
        // Serialized as a string and spliced into the document, because
        // mutating the live DOM would be undone by the next re-render.
        // An ordinary <img> pointing at a public placeholder image.
        //
        // Only a real <img> with an http(s) URL can be swapped for artwork in the
        // a data-URL source is stripped on paste, and a styled <section> is not
        // an image at all, so neither can be swapped for artwork in the editor.
        // A hosted grey tile keeps the element an image, which is what makes the
        // one-click replacement work.
        const preset = PLACEHOLDER_PRESETS[presetKey ?? placeholderPreset] ?? PLACEHOLDER_PRESETS.wide
        // The box keeps its shape whatever the column width is, because
        // aspect-ratio is measured against the width that `width` just set.
        const img = document.createElement('img')
        img.setAttribute('src', PLACEHOLDER_URL)
        img.setAttribute('alt', '图片占位·替换此处')
        img.setAttribute('width', preset.width)
        img.setAttribute(
          'style',
          'display:block;width:' + preset.width + ';height:auto;aspect-ratio:' + preset.ratio + ';'
            + 'object-fit:cover;vertical-align:bottom;background:#3a3f47;',
        )
        const markup = img.outerHTML

        const wrapper = root.cloneNode(true)
        // Find the same node in the clone by document order: ids are not in the
        // DOM, so the nth selectable in the clone matches the nth in the live tree.
        const liveAll = Array.from(root.querySelectorAll(SELECTABLE))
        const indexOfTarget = liveAll.indexOf(el)
        if (indexOfTarget < 0) return
        const cloneAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
        const cloneTarget = cloneAll[indexOfTarget]
        if (!cloneTarget) return
        cloneTarget.insertAdjacentHTML('afterend', markup)
        const nextDoc = wrapper.innerHTML

        commit(nextDoc)
        setHitInfo(`已插入图片占位框 · ${preset.label}`)
      }, [selectedPath, commit, snapshot])

      /**
       * Inserts an empty paragraph after the selected element.
       *
       * The article is a flow of blocks, so "add a line of text" means adding a
       * sibling paragraph — there is no separate text layer to attach to. The
       * new paragraph inherits nothing, deliberately: it is a plain block the
       * user then styles from the panel, rather than a copy of its neighbour
       * that would carry unexpected fonts or spacing.
       */
      const insertTextBlock = React.useCallback((tag = 'p') => {
        const root = surfaceRef.current
        if (!root || !selectedPath) return
        const el = elementOf(selectedPath)
        if (!el) return

        // Serialised and spliced into the document string; mutating the live
        // DOM would be undone by the next re-render.
        //
        // A block's own style depends on what it is: a heading carries its size
        // and weight so it reads as one immediately, a paragraph carries body
        // spacing. Inserting everything as <p> made headings impossible to create
        // from the panel.
        const BLOCK_STYLES = {
          p: 'margin:8px 0 0;padding:0;font-size:12px;line-height:1.8;color:#a3aab3;letter-spacing:.5px;',
          h1: 'margin:22px 0 0;padding:0;font-size:36px;line-height:1.45;color:#ffb340;letter-spacing:.5px;font-weight:bold;',
          h2: 'margin:18px 0 0;padding:0;font-size:22px;line-height:1.45;color:#ffffff;letter-spacing:.5px;font-weight:normal;',
          h3: 'margin:14px 0 0;padding:0;font-size:18px;line-height:1.4;color:#ffffff;letter-spacing:.5px;',
          h4: 'margin:12px 0 0;padding:0;font-size:15px;line-height:1.45;color:#ffb340;letter-spacing:.5px;',
        }
        const PLACEHOLDERS = {
          p: '在这里写一段话',
          h1: '在这里写大标题',
          h2: '在这里写小标题',
          h3: '在这里写章节标题',
          h4: '在这里写最小标题',
        }
        const pick = BLOCK_STYLES[tag] ? tag : 'p'
        const markup = '<' + pick + ' style="' + BLOCK_STYLES[pick] + '">' + PLACEHOLDERS[pick] + '</' + pick + '>'

        const wrapper = root.cloneNode(true)
        const liveAll = Array.from(root.querySelectorAll(SELECTABLE))
        const indexOfTarget = liveAll.indexOf(el)
        if (indexOfTarget < 0) return
        const cloneAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
        const cloneTarget = cloneAll[indexOfTarget]
        if (!cloneTarget) return
        cloneTarget.insertAdjacentHTML('afterend', markup)
        const nextDoc = wrapper.innerHTML

        // Select the new paragraph so its text can be typed straight away.
        const afterAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
        restoreHintRef.current = { index: indexOfTarget + 1, from: 'insert-text' }

        commit(nextDoc)
        setHitInfo('已插入一行文字，直接改下面的文本框')
      }, [selectedPath, commit])

      /**
       * Inserts a horizontal rule after the selection.
       *
       * Built from a styled <p> rather than <hr>: WeChat strips <hr>, and a
       * paragraph with a background is what survives the trip.
       */
      const insertDivider = React.useCallback(() => {
        const root = surfaceRef.current
        if (!root || !selectedPath) return
        const el = elementOf(selectedPath)
        if (!el) return

        const markup =
          '<p style="margin:16px 0;padding:0;height:2px;line-height:2px;font-size:0;'
          + 'background:#2e343d;border:0 none;box-sizing:border-box;">&nbsp;</p>'

        const wrapper = root.cloneNode(true)
        const liveAll = Array.from(root.querySelectorAll(SELECTABLE))
        const indexOfTarget = liveAll.indexOf(el)
        if (indexOfTarget < 0) return
        const cloneAll = Array.from(wrapper.querySelectorAll(SELECTABLE))
        const cloneTarget = cloneAll[indexOfTarget]
        if (!cloneTarget) return
        cloneTarget.insertAdjacentHTML('afterend', markup)
        const nextDoc = wrapper.innerHTML

        restoreHintRef.current = { index: indexOfTarget + 1, from: 'insert-hr' }
        commit(nextDoc)
        setHitInfo('已插入分隔线')
      }, [selectedPath, commit])

      /**
       * Ends a live drag: sync the panel to what the DOM now holds and record a
       * single undo step for the whole gesture.
       */
      const commitCurrent = React.useCallback(() => {
        const root = surfaceRef.current
        if (!root || !selectedPath) return
        const el = elementOf(selectedPath)
        if (el) setSelectedStyle(readStyleMap(el.getAttribute('style')))
        commit(snapshot())
      }, [commit, selectedPath, snapshot])

      /** Replaces the selected element's text, keeping its inner markup rules. */
      const applyText = React.useCallback(
        (value, record = true) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return
          const el = elementOf(selectedPath)
          if (!el) return
          if (el.tagName === 'IMG') {
            el.setAttribute('src', value)
          } else {
            // Update the text nodes only, never the element's children: that is
            // what keeps <strong>/<span>/<br> and their styling intact.
            writeEditableText(el, value)
          }
          if (record) {
            setSelectedText(value)
            // Committing rebuilds the whole menu, which destroys the field the
            // caret is in — the cursor jumped out on every keystroke. Typing
            // therefore only paints; the field owns its own text and the state
            // is refreshed on blur or Enter.
            commit(snapshot())
          } else {
            // Typing in the field: mark the document unsaved so the save-button
            // state and the refresh guard follow along.
            setStyleDirty(true)
            // Text length changes the element's box; keep the selection on it.
            setStyleVersion((v) => v + 1)
          }
        },
        [selectedPath, commit, snapshot],
      )

      /** Records one undo step after typing in the text field ends. */
      const commitText = React.useCallback(() => {
        const root = surfaceRef.current
        if (!root || !selectedPath) return
        const el = elementOf(selectedPath)
        if (el) setSelectedText(readEditableText(el))
        commit(snapshot())
      }, [selectedPath, commit, snapshot])

      /**
       * Sets an image's width. Both the width attribute and the inline
       * width style are written, because either one alone loses to the other
       * depending on how the entry point renders the HTML: the article mixes
       * width="100%", width="420" and style-only forms.
       */
      /**
       * Sets an image's width from a percentage.
       *
       * `record` mirrors the colour control: a live slider drag only paints, so
       * the menu is not rebuilt on every pointer move (which made the thumb
       * impossible to drag), and one undo step is recorded on release.
       *
       * Widths are written as percentages on purpose: the article is a flowing
       * layout, so a pixel width would overflow narrow phones while a percentage
       * tracks the column.
       */
      const applyImageSize = React.useCallback(
        (value, record = true) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return
          const el = elementOf(selectedPath)
          if (!el || el.tagName !== 'IMG') return
          const raw = String(value ?? '').trim()
          if (!raw) return

          // A bare number means percent here, matching what the slider shows.
          const numeric = /^\d+(\.\d+)?$/.test(raw) ? raw : raw.replace(/%$/, '')
          const percent = Number.parseFloat(numeric)
          if (!Number.isFinite(percent)) return
          const clamped = Math.max(1, Math.min(100, percent))
          const cssValue = `${clamped}%`

          // Read the live element's current serialization, apply the new width to
          // it, and splice THAT back into the document string. Taking
          // `snapshot()` of the whole surface re-renders from `doc`, which still
          // holds the pre-drag width, so the slider visibly snapped back.
          const before = el.outerHTML
          el.setAttribute('width', cssValue)
          const next = { ...readStyleMap(el.getAttribute('style')) }
          next['width'] = cssValue
          next['height'] = 'auto'
          el.setAttribute('style', styleToString(next))
          const after = el.outerHTML

          const root2 = surfaceRef.current
          const liveDoc = root2 ? root2.innerHTML : doc
          // Replace that one image in the document string. A live drag has been
          // mutating this element, so the stored markup may not be byte-identical
          // to `before`; fall back to "the Nth <img>" by position.
          let patched = liveDoc
          const idx = liveDoc.indexOf(before)
          if (idx >= 0) {
            patched = liveDoc.slice(0, idx) + after + liveDoc.slice(idx + before.length)
          } else if (root2) {
            const allImgs = Array.from(root2.querySelectorAll('img'))
            const nth = allImgs.indexOf(el)
            const re = /<img\b[^>]*>/gi
            let seen = -1
            patched = liveDoc.replace(re, (tag) => {
              seen += 1
              return seen === nth ? after : tag
            })
          }

          if (record) {
            setSelectedStyle(next)
            setImgWidth(cssValue)
            commit(patched.replace(/\s*class=""/g, ''))
          }
          // A live drag deliberately changes no React state: any state update
          // re-renders the menu and would snap the thumb back.
        },
        [selectedPath, commit, snapshot, doc],
      )

      /** Records one undo step after a slider drag ends. */
      const commitImageSize = React.useCallback(
        (value) => {
          applyImageSize(value, true)
        },
        [applyImageSize],
      )

      // Temporary diagnostic: shows what the drag machinery currently sees.
      const dragDebug = moveMode
        ? `移动模式${drag?.active ? '·拖拽中' : ''}${selRect ? '·框' + Math.round(selRect.left) + ',' + Math.round(selRect.top) : '·无框'}`
        : ''
      const DEFAULT_STATUS = dragDebug || 'Ctrl+Z 撤销 · Ctrl+Y 重做 · Ctrl+S 保存'
      const statusText = hitInfo || status || DEFAULT_STATUS
      // The idle hint stays quiet; anything else is a response to the user and
      // gets a brief highlight so it is noticed.
      const isDefaultStatus = statusText === DEFAULT_STATUS

      // Group dimensions. Every control in the bar shares one height and one
      // border treatment so the row reads as a set of grouped tools rather than
      // buttons of assorted sizes.
      const GROUP_HEIGHT = '26px'
      const GROUP_BORDER = '1px solid rgba(128,128,128,0.35)'
      const groupStyle = (extra) => ({
        display: 'flex',
        alignItems: 'stretch',
        height: GROUP_HEIGHT,
        borderRadius: '6px',
        overflow: 'hidden',
        border: GROUP_BORDER,
        flex: '0 0 auto',
        boxSizing: 'border-box',
        ...extra,
      })
      // A button inside a group: no border of its own, divides with a hairline.
      const groupButton = (options) => ({
        padding: '0 9px',
        border: 'none',
        borderLeft: options.first ? 'none' : '1px solid rgba(128,128,128,0.25)',
        background: options.active ? '#247bbf' : 'transparent',
        color: options.active ? '#fff' : 'inherit',
        cursor: options.enabled ? 'pointer' : 'default',
        fontSize: '11px',
        lineHeight: 1,
        whiteSpace: 'nowrap',
        opacity: options.enabled === false ? 0.35 : 1,
      })

      const toolbar = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            padding: '7px 10px',
            borderBottom: '1px solid rgba(128,128,128,0.24)',
            flex: '0 0 auto',
            fontSize: '11px',
            flexWrap: 'wrap',
          },
        },
        // File navigation: back to the list, or re-read this file from disk.
        h(
          'div',
          { style: groupStyle({}), title: '文件' },
          h(
            'button',
            { type: 'button', onClick: closeFile, style: groupButton({ first: true, enabled: true }) },
            '← 文件',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: reloadFile,
              disabled: !openedFile,
              title: '从磁盘重新加载这个文件（外部改动后用它）',
              style: groupButton({ enabled: Boolean(openedFile) }),
            },
            '↻ 刷新',
          ),
        ),
        // History and commit: undo, redo, then save. All three act on the
        // document's edit stack, so they belong together.
        h(
          'div',
          { style: groupStyle({}), title: '撤销 / 重做 / 保存' },
          h(
            'button',
            {
              type: 'button',
              onClick: undo,
              disabled: !canUndo,
              style: groupButton({ first: true, enabled: canUndo }),
            },
            '↶ 撤销',
          ),
          h(
            'button',
            { type: 'button', onClick: redo, disabled: !canRedo, style: groupButton({ enabled: canRedo }) },
            '↷ 重做',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: save,
              disabled: saving || !dirty,
              title: '保存到文件（Ctrl+S）',
              style: groupButton({ enabled: dirty && !saving, active: dirty && !saving }),
            },
            saving ? '保存中…' : dirty ? '保存' : '已保存',
          ),
        ),
        // Canvas width: preview the article at the common phone widths.
        h(
          'div',
          { style: groupStyle({}), title: '画布显示宽度（模拟不同手机屏幕）' },
          ...[
            ['自适应', 560],
            ['375', 375],
            ['393', 393],
            ['414', 414],
          ].map(([label, width], index) =>
            h(
              'button',
              {
                key: width,
                type: 'button',
                onClick: () => setCanvasWidth(width),
                style: groupButton({
                  first: index === 0,
                  enabled: true,
                  active: canvasWidth === width,
                }),
              },
              label,
            ),
          ),
        ),
        // Selection navigation: moves the highlight, never the document.
        h(
          'div',
          {
            style: groupStyle({}),
            title: '上一级＝选中父级　下一级＝进入第一个子元素　上个/下个元素＝同级之间切换',
          },
          ...[
            ['up', '上一级', '选中父级'],
            ['down', '下一级', '选中第一个子元素'],
            ['left', '上个元素', '上一个同级元素'],
            ['right', '下个元素', '下一个同级元素'],
          ].map(([dir, label, title], index) =>
            h(
              'button',
              {
                key: dir,
                type: 'button',
                title,
                disabled: !selectedPath,
                onMouseDown: (e) => e.preventDefault(),
                onClick: () => navigateSelection(dir),
                style: groupButton({ first: index === 0, enabled: Boolean(selectedPath) }),
              },
              label,
            ),
          ),
        ),
                        // A plain button that opens a floating list, not a native <select>.
        //
        // A <select> inside the toolbar sat in a flex box with `overflow:hidden`
        // and a fixed height, and it collapsed to an empty strip whatever size
        // it was given. The floating list has no such dependency.
        h(
          'div',
          {
            // `overflow: visible` overrides the group's own hidden clipping:
            // the menu is absolutely positioned and would otherwise be cut off.
            style: groupStyle({ position: 'relative', overflow: 'visible' }),
            title: '在选中元素后面插入内容',
          },
          h(
            'button',
            {
              type: 'button',
              disabled: !selectedPath,
              'data-dsh-insert-menu': '',
              onClick: (e) => {
                // Anchor the list to the button's own rectangle: the menu is
                // rendered with `position: fixed` so no ancestor can clip it.
                const rect = e.currentTarget.getBoundingClientRect()
                setInsertAnchor({ left: rect.left, top: rect.bottom + 4 })
                setInsertOpen((v) => !v)
              },
              title: '在选中元素后面插入',
              style: groupButton({ first: true, enabled: Boolean(selectedPath), active: insertOpen }),
            },
            '+ 插入 ▾',
          ),
          insertOpen
            ? h(
                'div',
                {
                  'data-dsh-insert-menu': '',
                  style: {
                    // Fixed, not absolute: the toolbar's flex containers clip
                    // absolutely positioned children in this host.
                    position: 'fixed',
                    top: (insertAnchor?.top ?? 0) + 'px',
                    left: (insertAnchor?.left ?? 0) + 'px',
                    zIndex: 10000,
                    minWidth: '168px',
                    padding: '3px',
                    borderRadius: '6px',
                    border: '1px solid rgba(128,128,128,0.35)',
                    background: '#22262d',
                    boxShadow: '0 8px 22px rgba(0,0,0,0.55)',
                  },
                },
                ...INSERT_ITEMS.map(([value, label]) =>
                  h(
                    'button',
                    {
                      key: value,
                      type: 'button',
                      onClick: () => {
                        setInsertOpen(false)
                        if (value.startsWith('img:')) insertPlaceholder(value.slice(4))
                        else if (value === 'hr') insertDivider()
                        else insertTextBlock(value)
                      },
                      style: {
                        display: 'block',
                        width: '100%',
                        padding: '4px 8px',
                        border: 'none',
                        borderRadius: '4px',
                        background: 'transparent',
                        color: 'inherit',
                        cursor: 'pointer',
                        fontSize: '11px',
                        lineHeight: 1.6,
                        textAlign: 'left',
                        whiteSpace: 'nowrap',
                      },
                      onMouseEnter: (e) => {
                        e.currentTarget.style.background = 'rgba(36,123,191,0.28)'
                      },
                      onMouseLeave: (e) => {
                        e.currentTarget.style.background = 'transparent'
                      },
                    },
                    label,
                  ),
                ),
              )
            : null,
        ),
        // Copies the article as rich text straight from the editor, so the user
        // does not have to switch to the preview page first. See copyEditorRich.
        h(
          'div',
          { style: groupStyle({}), title: '复制成富文本，粘到公众号编辑器可保留排版' },
          h(
            'button',
            {
              type: 'button',
              onClick: () => void copyEditorRich(),
              style: groupButton({ first: true, enabled: true, active: editorCopied }),
            },
            editorCopied ? '已复制' : '复制富文本',
          ),
        ),
        // Receives the WeChat editor's content through the bundled userscript and
        // lets it be pulled into the canvas.
        h(
          'div',
          { style: groupStyle({}) },
          h(
            'button',
            {
              type: 'button',
              title: '通过油猴脚本，把微信公众平台后台的草稿内容读取到编辑画布',
              onClick: () => {
                void refreshPush()
                setPushOpen(true)
              },
              style: groupButton({ first: true, enabled: true, active: pushOpen }),
            },
            '读取后台草稿',
          ),
        ),
      )

      // The status line gets its own row under the toolbar: sharing a line with
      // the buttons squeezed it to a few characters, so messages were unreadable.
      const statusBar = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            padding: '3px 12px',
            borderBottom: '1px solid rgba(128,128,128,0.18)',
            background: 'rgba(128,128,128,0.05)',
            flex: '0 0 auto',
            fontSize: '11px',
            lineHeight: 1.6,
            minHeight: '20px',
          },
        },
        h(
          'span',
          {
            key: statusText,
            className: isDefaultStatus ? undefined : 'dsh-wechat-typeset-status-flash',
            style: {
              opacity: isDefaultStatus ? 0.5 : 0.85,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              borderRadius: '3px',
              padding: '0 4px',
            },
            title: statusText,
          },
          statusText,
        ),
      )

      const panelRow = (field) => {
        const value = selectedStyle[field.key] ?? ''
        const onChange = (v, record = true) => applyStyle(field.key, v, record)
        let control
        if (field.type === 'color') {
          const isDefault = isTransparentColor(value)
          // The text box speaks HEX (#d2d7de), which is what people read and
          // copy; rgb()/rgba() stay legal input because the source uses them.
          const hex = toHexColor(value) || '#ffffff'
          const shown = isDefault ? '' : hex
          control = h(
            'div',
            { style: { display: 'flex', gap: '4px', alignItems: 'center' } },
            h('input', {
              type: 'color',
              value: hex,
              title: `当前：${isDefault ? '透明' : value}`,
              // Live drag: paint only. One undo step is recorded on release.
              onChange: (e) => onChange(e.target.value, false),
              onBlur: (e) => {
                onChange(e.target.value, false)
                commitCurrent()
              },
              style: { width: '26px', height: '22px', padding: 0, border: 'none', background: 'none' },
            }),
            h('input', {
              type: 'text',
              // Uncontrolled: typing a hex value must not be interrupted by the
              // menu rebuilding after each character.
              defaultValue: shown,
              placeholder: isDefault ? '透明' : '#rrggbb',
              onChange: (e) => {
                const next = e.target.value.trim()
                // Accept a partial hex while typing without repainting wildly,
                // then apply once it is a complete #rgb / #rrggbb value.
                if (next === '') {
                  onChange('', true)
                  return
                }
                if (/^#[0-9a-f]{3}$/i.test(next) || /^#[0-9a-f]{6}$/i.test(next)) {
                  onChange(next, false)
                } else if (/^[0-9a-f]{6}$/i.test(next)) {
                  onChange(`#${next}`, false)
                }
              },
              onBlur: () => commitCurrent(),
              onKeyDown: (e) => {
                if (e.key === 'Enter') commitCurrent()
              },
              style: INPUT,
              spellCheck: false,
            }),
            h(
              'button',
              {
                type: 'button',
                title: '设为透明（清除这个属性）',
                onClick: () => onChange('', true),
                style: { ...BTN, padding: '3px 5px' },
              },
              '⊘',
            ),
          )
        } else if (field.type === 'select') {
          // A value coming from the document may not be in the list; show it as
          // its own entry so selecting it does not silently rewrite the font.
          const options = field.options.includes(value) ? field.options : [...field.options, value]
          const labelOf = (opt) => field.labels?.[opt] ?? (opt === '' ? '默认' : opt)
          control = h(
            'select',
            {
              // Uncontrolled with a live handler: a controlled select would be
              // reset by the menu rebuild and could snap back to the old value.
              defaultValue: value,
              onChange: (e) => onChange(e.target.value, true),
              style: INPUT,
            },
            options.map((opt) => h('option', { key: opt, value: opt }, labelOf(opt))),
          )
        } else if (field.type === 'weight') {
          // Slider over the weights the common fonts actually ship: 100–900 in
          // steps of 100. An unset value shows the middle of the range so the
          // thumb has a home; dragging from there writes a concrete weight.
          const WEIGHT_LABELS = {
            100: '极细', 200: '特细', 300: '细体', 400: '常规',
            500: '中等', 600: '半粗', 700: '粗体', 800: '特粗', 900: '极粗',
          }
          const currentWeight = Number(String(value).trim()) || 400
          const weightText = String(value).trim() === '' ? '默认' : `${currentWeight} ${WEIGHT_LABELS[currentWeight] ?? ''}`
          control = h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('input', {
              type: 'range',
              min: '100',
              max: '900',
              step: '100',
              // Uncontrolled so the thumb is not fought over mid-drag.
              defaultValue: String(currentWeight),
              onInput: (e) => onChange(e.target.value, false),
              onChange: (e) => onChange(e.target.value, false),
              onMouseUp: (e) => {
                onChange(e.target.value, true)
                commitCurrent()
              },
              onKeyUp: () => commitCurrent(),
              style: { flex: '1 1 auto', accentColor: '#247bbf', cursor: 'pointer' },
            }),
            h(
              'span',
              {
                style: {
                  width: '58px',
                  flex: '0 0 auto',
                  textAlign: 'right',
                  fontSize: '9px',
                  opacity: 0.7,
                  fontFamily: 'Consolas,Menlo,monospace',
                },
              },
              weightText,
            ),
          )
        } else if (field.type === 'align') {
          // Two groups of three, like a word processor. Horizontal alignment is
          // `text-align`; vertical alignment is `vertical-align`, which only
          // moves text inside a table cell — the panel says so rather than
          // pretending the control always bites.
          const H_OPTS = [
            ['', '左对齐', '靠左'],
            ['center', '居中', '水平居中'],
            ['right', '右对齐', '靠右'],
          ]
          const V_OPTS = [
            ['', '顶端', '顶端对齐'],
            ['middle', '居中', '垂直居中'],
            ['bottom', '底端', '底端对齐'],
          ]
          const opts = field.axis === 'v' ? V_OPTS : H_OPTS
          // Read the value from the element's own style attribute rather than
          // from the computed style in `selectedStyle`: computed values follow
          // CSS rules and can differ from what the user just picked, which made
          // the highlight blink out right after a click.
          const alignValue = (() => {
            const root = surfaceRef.current
            const el = root && selectedPath ? elementOf(selectedPath) : undefined
            if (!el) return value
            if (field.axis === 'h' && el.tagName === 'IMG') {
              // A block image is aligned through auto side margins, not
              // text-align, so the highlight has to be derived from those.
              const own = readStyleMap(el.getAttribute('style'))
              const display = own.display || window.getComputedStyle(el).display
              if (display === 'block' || display === 'flex') {
                const ml = own['margin-left']
                const mr = own['margin-right']
                if (ml === 'auto' && mr === 'auto') return 'center'
                if (ml === 'auto') return 'right'
                return ''
              }
            }
            const own = readStyleMap(el.getAttribute('style'))[field.key]
            return own ?? ''
          })()
          const vHint = field.axis === 'v' && selectedTag !== 'td' && selectedTag !== 'span'
            ? h(
                'div',
                { style: { marginTop: '3px', fontSize: '9px', lineHeight: 1.5, opacity: 0.55 } },
                '垂直对齐只对表格单元格（td）和行内元素生效',
              )
            : null
          control = h(
            'div',
            null,
            h('div', { style: { display: 'flex', gap: '2px' } },
              ...opts.map(([val, label, tip]) =>
                h(
                  'button',
                  {
                    key: val || 'default',
                    type: 'button',
                    title: tip,
                    onClick: () => {
                    // Paint the selection immediately: commit() rebuilds the
                    // editor and the restoration pass reads computed styles, so
                    // without this the highlight blinks off before settling.
                    setSelectedStyle((prev) => {
                      const next = { ...prev }
                      if (val === '') delete next[field.key]
                      else next[field.key] = val
                      return next
                    })
                    onChange(val, true)
                  },
                  style: {
                      // Equal thirds: `flex-basis: 0` makes all three the same
                      // width whatever their label length, so the group reads as
                      // a segmented control rather than a row of unequal chips.
                      flex: '1 1 0',
                      minWidth: 0,
                      padding: '3px 0',
                      border: alignValue === val ? '1px solid #247bbf' : '1px solid #3a4049',
                      borderRadius: '4px',
                      background: alignValue === val ? 'rgba(36,123,191,0.25)' : 'transparent',
                      color: alignValue === val ? '#7fd1ff' : 'inherit',
                      cursor: 'pointer',
                      fontSize: '10px',
                      lineHeight: 1.4,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      opacity: alignValue === val ? 1 : 0.7,
                    },
                  },
                  label,
                ),
              ),
            ),
            vHint,
          )
        } else if (field.type === 'lineHeight') {
          // A bare number is a multiplier and must stay unitless; a number with
          // px is a length and is kept as written.
          control = h('input', {
            type: 'text',
            defaultValue: value,
            placeholder: '如 1.9 或 24px',
            onChange: (e) => {
              const next = e.target.value.trim()
              if (next === '') {
                onChange('', false)
                return
              }
              // Digits, an optional decimal part, and an optional px suffix.
              if (/^-?\d+(\.\d+)?(px)?$/.test(next)) onChange(next, false)
            },
            onBlur: () => commitCurrent(),
            onKeyDown: (e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitCurrent()
                e.currentTarget.blur()
              }
            },
            style: INPUT,
          })
        } else if (field.type === 'pxBare') {
          // Like `px`, but the number alone is shown: the unit is implied, and
          // leaving "px" inside the box made the field read as text.
          control = h('input', {
            type: 'text',
            // ".5px" becomes ".5" after stripping the unit; a leading zero reads
            // as a number rather than a stray dot.
            defaultValue: String(value).replace(/px$/i, '').replace(/^\./, '0.'),
            placeholder: '0',
            inputMode: 'numeric',
            onChange: (e) => {
              const next = e.target.value.trim()
              if (next === '') {
                onChange('', false)
                return
              }
              if (/^-?\d+(\.\d+)?$/.test(next)) onChange(`${next}px`, false)
            },
            onBlur: () => commitCurrent(),
            onKeyDown: (e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitCurrent()
                e.currentTarget.blur()
              }
            },
            style: INPUT,
          })
        } else if (field.type === 'px') {
          // Pixel fields show a bare number and write `${n}px`; `auto` and other
          // keywords pass through untouched so the panel never invents a unit.
          const pxMatch = String(value).match(/^(-?\d+(?:\.\d+)?)px$/)
          // Uncontrolled: a controlled field would be rebuilt by the menu's
          // re-render after every keystroke and lose the caret mid-typing.
          control = h('input', {
            type: 'text',
            defaultValue: pxMatch ? pxMatch[1] : value === '0px' ? '0' : value,
            placeholder: '留空',
            inputMode: 'numeric',
            onChange: (e) => {
              const next = e.target.value.trim()
              if (next === '') {
                onChange('', false)
                return
              }
              if (/^-?\d+(\.\d+)?$/.test(next)) {
                onChange(`${next}px`, false)
              } else {
                onChange(next, false)
              }
            },
            onBlur: () => commitCurrent(),
            onKeyDown: (e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitCurrent()
                e.currentTarget.blur()
              }
            },
            style: INPUT,
          })
        } else {
          control = h('input', {
            type: 'text',
            value,
            placeholder: field.placeholder ?? '',
            onChange: (e) => onChange(e.target.value),
            style: INPUT,
          })
        }
        return h(
          'div',
          { key: field.key, style: { marginBottom: '6px' } },
          h('div', { style: { opacity: 0.6, marginBottom: '2px' } }, field.label),
          control,
        )
      }

      /**
       * The property editor for the current selection.
       *
       * Returns the same controls the sidebar shows, so the right-click menu and
       * the sidebar offer one editing surface rather than two that could drift.
       */
      /**
       * A collapsible list of all eight box-model spacings.
       *
       * Spacing is written per side rather than with the `padding`/`margin`
       * shorthand: a shorthand would overwrite the other three sides, and the
       * article already mixes `padding:3px 8px` with `padding:0`, so reading
       * them back as four independent values is the only way the panel can show
       * the truth. Fields are pixel-only and hold a bare number.
       */
      /**
       * True when an element holds only text, not a structure.
       *
       * Editing the text of a wrapper would flatten whatever is inside it —
       * its spans, images, line breaks and their styling. So the text field is
       * offered only for the innermost elements: block containers have their
       * own children to edit instead, and the image field is handled separately.
       */
      /**
       * True when the element is a container rather than a run of text.
       *
       * Text properties (font, size, colour, spacing…) describe glyphs. On a
       * container they would either do nothing or quietly restyle every child,
       * which is not what "select this block" means. The panel therefore hides
       * them and points at the text inside instead.
       */
      const isContainer = (el) => {
        if (!el) return false
        const tag = el.tagName.toLowerCase()
        if (tag === 'img' || tag === 'span') return false
        // A cell, block or list item is a container only when it actually holds
        // something inside. A <td> whose whole content is one line of text is a
        // text run in practice — the article's small grey labels are exactly
        // that — and hiding its font controls left those labels unstyleable.
        //
        // <br> is not counted: it is a line break inside the text, not a child
        // worth selecting, and counting it made a paragraph turn from "text" into
        // "container" the moment the user pressed Enter.
        return Array.from(el.children).some((child) => child.tagName.toLowerCase() !== 'br')
      }

      /**
       * True when an element holds only its own text, with nothing inside worth
       * selecting separately.
       */

      const isTextLeaf = (el) => {
        if (!el) return false
        const tag = el.tagName.toLowerCase()
        if (tag === 'img') return false
        // Any inline child that itself carries text means the real target is
        // deeper; any block child means this node is a container.
        const BLOCKISH = new Set(['section', 'p', 'div', 'table', 'tbody', 'tr', 'td', 'h1', 'h2', 'h3', 'ul', 'ol', 'li', 'img'])
        const hasBlockChild = Array.from(el.children).some((child) =>
          BLOCKISH.has(child.tagName.toLowerCase()),
        )
        if (hasBlockChild) return false
        return (el.textContent ?? '').trim().length > 0
      }

      /**
       * The chain of ancestors from the editor root down to the selection.
       *
       * The article nests section > table > td > span several levels deep, and
       * a click gives no clue which of those was hit. This builds one short
       * label per level — using the level's own text when it has any, else its
       * role — so the panel can show exactly where the selection sits and let
       * any ancestor be picked directly.
       */
      const buildBreadcrumb = (el, root) => {
        if (!el || !root) return []
        const chain = []
        let node = el
        while (node && node !== root) {
          if (byElement.has(node)) chain.push(node)
          node = node.parentElement
        }
        chain.reverse()

        return chain.map((node, index) => {
          const tag = node.tagName.toLowerCase()
          const own = (node.textContent ?? '').replace(/\s+/g, ' ').trim()
          // Prefer readable text; fall back to the element's role, then the tag.
          const label =
            tag === 'img'
              ? '图片'
              : own
                ? own.slice(0, 10) + (own.length > 10 ? '…' : '')
                : roleHint(tag) || tag
          return {
            id: byElement.get(node),
            label,
            tag,
            depth: index,
            current: node === el,
          }
        })
      }

      /** A short, plain-language role for a tag, shown beside the tag name.
       *
       * Several elements exist only to make the layout work — table cells,
       * wrappers, the editor root — and selecting one can look like a mistake
       * unless the panel says what it is.
       */
      const roleHint = (tag) => {
        switch (tag) {
          case 'td':
            return '表格单元格·排版用'
          case 'table':
            return '表格·排版用'
          case 'tr':
            return '表格行'
          case 'section':
            return '区块'
          case 'div':
            return '容器'
          case 'span':
            return '行内文字'
          case 'p':
            return '段落'
          case 'h1':
            return '大标题'
          case 'h2':
            return '小标题'
          case 'img':
            return '图片'
          case 'strong':
            return '加粗'
          default:
            return ''
        }
      }

      /** A small heading that divides the panel's text and box sections. */
      /**
       * A collapsible group of property rows.
       *
       * The panel carries twenty-odd controls; folding by group keeps the whole
       * set reachable without a long scroll to the one field in use.
       */
      const group = (key, label, children) => {
        const open = openGroups[key] !== false
        const toggle = () => setOpenGroups((prev) => ({ ...prev, [key]: !open }))
        return h(
          React.Fragment,
          null,
          h(
            'button',
            {
              type: 'button',
              onClick: toggle,
              title: open ? '收起' : '展开',
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                width: '100%',
                marginTop: '10px',
                paddingTop: '5px',
                paddingLeft: 0,
                paddingRight: 0,
                paddingBottom: '5px',
                border: 'none',
                borderTop: '1px solid rgba(128,128,128,0.22)',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '.5px',
                textAlign: 'left',
              },
            },
            h('span', { style: { width: '10px', opacity: 0.65 } }, open ? '▾' : '▸'),
            h('span', { style: { opacity: 0.8 } }, label),
          ),
          open ? h('div', null, children) : null,
        )
      }

      /**
       * Border editor: width, style and colour as three controls.
       *
       * A border is written as one shorthand string ("1px solid #ccc"), which is
       * hostile to edit by hand — mistyping the order silently drops the whole
       * declaration. Splitting it into its three parts keeps the value valid and
       * makes "no border" an explicit state rather than a string to remember.
       */
      const buildBorderEditor = () => {
        const own = (() => {
          const root = surfaceRef.current
          const el = root && selectedPath ? elementOf(selectedPath) : undefined
          if (!el) return ''
          return String(readStyleMap(el.getAttribute('style'))['border'] ?? '')
        })()

        // Parse "1px solid #ccc" into its parts, tolerating any order.
        const parts = { width: '0', style: 'none', color: '#cccccc' }
        for (const token of own.trim().split(/\s+/)) {
          if (!token) continue
          if (/^(\d+(\.\d+)?(px|em|rem)?)$/i.test(token)) parts.width = token.replace(/[^\d.]/g, '') || '0'
          else if (/^#[0-9a-f]{3,8}$/i.test(token) || /^rgba?\(/i.test(token)) parts.color = token
          else if (/^(none|solid|dashed|dotted|double)$/i.test(token)) parts.style = token
        }
        const isNone = parts.style === 'none' || parts.width === '0' || own === '' || own === '0' || own === '0 none'

        const write = (next, record = false) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return
          const el = elementOf(selectedPath)
          if (!el) return
          const box = { ...readStyleMap(el.getAttribute('style')) }
          if (next.style === 'none' || next.width === '0' || next.width === '') {
            box['border'] = '0 none'
          } else {
            box['border'] = `${next.width}px ${next.style} ${next.color}`
          }
          el.setAttribute('style', styleToString(box))
          if (record) {
            setSelectedStyle(box)
            commit(snapshot())
          } else {
            // Live edit: no commit yet, but the document already changed.
            setStyleDirty(true)
            // Re-measure: border/background edits can change the element's box.
            setStyleVersion((v) => v + 1)
          }
        }

        const current = isNone
          ? { width: '0', style: 'none', color: parts.color }
          : { width: parts.width.replace(/px$/i, ''), style: parts.style, color: parts.color }

        const commitBorder = (next) => write(next, true)

        const row = (label, control) =>
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' } },
            h('span', { style: { width: '38px', flex: '0 0 auto', opacity: 0.65, fontSize: '10px' } }, label),
            control,
          )

        // Width
        const widthInput = h('input', {
          type: 'text',
          defaultValue: current.width,
          placeholder: '0',
          inputMode: 'numeric',
          onChange: (e) => write({ ...current, width: e.target.value.trim() || '0' }, false),
          onBlur: (e) => commitBorder({ ...current, width: e.target.value.trim() || '0' }),
          onKeyDown: (e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitBorder({ ...current, width: e.target.value.trim() || '0' })
              e.currentTarget.blur()
            }
          },
          style: { ...INPUT, flex: '1 1 auto', fontSize: '10px' },
        })

        // Style
        const STYLES = [
          ['none', '无'],
          ['solid', '实线'],
          ['dashed', '虚线'],
          ['dotted', '点线'],
          ['double', '双线'],
        ]
        const styleSelect = h(
          'select',
          {
            defaultValue: current.style || 'none',
            onChange: (e) => commitBorder({ ...current, style: e.target.value }),
            style: { ...INPUT, flex: '1 1 auto', fontSize: '10px' },
          },
          ...STYLES.map(([v, label]) => h('option', { key: v, value: v }, label)),
        )

        // Colour
        const hexColor = (() => {
          const c = current.color
          if (/^#[0-9a-f]{6}$/i.test(c)) return c
          if (/^#[0-9a-f]{3}$/i.test(c)) return '#' + c.slice(1).split('').map((x) => x + x).join('')
          return '#cccccc'
        })()
        const colorInput = h('input', {
          type: 'color',
          defaultValue: hexColor,
          onChange: (e) => write({ ...current, color: e.target.value }, false),
          onBlur: (e) => commitBorder({ ...current, color: e.target.value }),
          style: { width: '30px', height: '22px', padding: 0, border: 'none', background: 'none', flex: '0 0 auto' },
        })

        // Preview swatch
        const preview = h('div', {
          style: {
            height: '18px',
            marginBottom: '6px',
            borderRadius: '3px',
            background: '#f4f2ee',
            border:
              current.style === 'none' || current.width === '0'
                ? '1px dashed rgba(128,128,128,0.4)'
                : `${current.width}px ${current.style} ${current.color}`,
          },
        })

        return h(
          'div',
          null,
          preview,
          row('粗细', h('div', { style: { display: 'flex', alignItems: 'center', gap: '3px', flex: '1 1 auto' } }, widthInput, h('span', { style: { fontSize: '9px', opacity: 0.4 } }, 'px'))),
          row('线型', styleSelect),
          row('颜色', colorInput),
          current.style === 'none' || current.width === '0'
            ? h(
                'div',
                { style: { fontSize: '9px', opacity: 0.5, marginTop: '2px' } },
                '当前无边框',
              )
            : null,
        )
      }

      /**
       * Background image for the selected box.
       *
       * The image is applied as `background-image` on the element itself, so it
       * paints behind the text without becoming a child node — that keeps "box"
       * and "text" as independent layers. "图片占位" drops in the shared grey
       * placeholder, which the user later replaces by pasting a URL.
       */
      const buildBackgroundImage = () => {
        const current = String(selectedStyle['background-image'] ?? '')
        const match = current.match(/url\((['"]?)(.*?)\1\)/)
        const url = match ? match[2] : ''
        const isPlaceholder = url.startsWith('data:image/png;base64,')

        const applyBg = (nextUrl, record = true) => {
          const root = surfaceRef.current
          if (!root || !selectedPath) return
          const el = elementOf(selectedPath)
          if (!el) return
          const box = { ...readStyleMap(el.getAttribute('style')) }
          if (!nextUrl) {
            delete box['background-image']
            delete box['background-size']
            delete box['background-position']
            delete box['background-repeat']
          } else {
            box['background-image'] = `url(${nextUrl})`
            box['background-size'] = box['background-size'] ?? 'cover'
            box['background-position'] = box['background-position'] ?? 'center'
            box['background-repeat'] = box['background-repeat'] ?? 'no-repeat'
          }
          el.setAttribute('style', styleToString(box))
          if (record) {
            setSelectedStyle(box)
            commit(snapshot())
          } else {
            // Live edit: no commit yet, but the document already changed.
            setStyleDirty(true)
            // Re-measure: border/background edits can change the element's box.
            setStyleVersion((v) => v + 1)
          }
        }

        return h(
          'div',
          { style: { marginBottom: '6px' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '2px' } },
            h('span', { style: { opacity: 0.6 } }, '背景图'),
            isPlaceholder
              ? h(
                  'span',
                  { style: { fontSize: '9px', opacity: 0.5, background: 'rgba(128,128,128,0.15)', padding: '0 4px', borderRadius: '3px' } },
                  '占位中',
                )
              : null,
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '3px' } },
            h(
              'button',
              {
                type: 'button',
                onClick: () => {
                  // No data-URL image here either: it would be stripped. The button
                  // toggles a CSS-only "needs an image" marker on the element.
                  const root = surfaceRef.current
                  if (!root || !selectedPath) return
                  const el = elementOf(selectedPath)
                  if (!el) return
                  const box = { ...readStyleMap(el.getAttribute('style')) }
                  const marked = box['background-image'] === 'none' && box['background-color']
                  if (marked) {
                    delete box['background-color']
                    delete box['background-image']
                  } else {
                    delete box['background-image']
                    box['background-color'] = box['background-color'] ?? '#3a3f47'
                    box['background-image'] = 'none'
                  }
                  el.setAttribute('style', styleToString(box))
                  setSelectedStyle(box)
                  commit(snapshot())
                },
                title: url ? '去掉背景图' : '标记为待放背景图（灰色底）',
                style: { ...BTN, flex: '1 1 auto', padding: '3px 0', fontSize: '10px' },
              },
              url ? '清除背景图' : '标记待放图',
            ),
          ),
          url
            ? h('input', {
                type: 'text',
                // Uncontrolled for the same reason: pasting an address should
                // not lose the field halfway through.
                defaultValue: isPlaceholder ? '' : url,
                placeholder: isPlaceholder ? '粘贴图片地址替换占位图' : '',
                onChange: (e) => {
                  const next = e.target.value.trim()
                  if (next && /^https?:\/\//i.test(next)) applyBg(next, false)
                },
                onBlur: (e) => {
                  const next = e.target.value.trim()
                  if (next && /^https?:\/\//i.test(next)) applyBg(next, true)
                },
                style: { ...INPUT, marginTop: '3px', fontSize: '10px' },
              })
            : null,
        )
      }

      const buildBoxEditor = () => {
        const read = (prefix, side) => {
          const v = String(selectedStyle[`${prefix}-${side}`] ?? '').trim()
          if (!v) return ''
          const px = v.match(/^(-?\d+(?:\.\d+)?)px$/)
          return px ? px[1] : v
        }

        const write = (prefix, side, next, record = true) => {
          if (next === '') {
            applyStyle(`${prefix}-${side}`, '', record)
            return
          }
          if (/^-?\d+(\.\d+)?$/.test(next)) {
            applyStyle(`${prefix}-${side}`, `${next}px`, record)
          }
        }

        const row = (prefix, side, label) =>
          h(
            'div',
            {
              key: `${prefix}-${side}`,
              style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '3px' },
            },
            h('span', { style: { width: '52px', opacity: 0.65, fontSize: '10px' } }, label),
            h('input', {
              type: 'text',
              // Uncontrolled, same reason as the px fields: a rebuild on every
              // keystroke would drop the caret.
              defaultValue: read(prefix, side),
              placeholder: '0',
              inputMode: 'numeric',
              onChange: (e) => write(prefix, side, e.target.value.trim(), false),
              onBlur: () => commitCurrent(),
              onKeyDown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitCurrent()
                  e.currentTarget.blur()
                }
              },
              style: { ...INPUT, flex: '1 1 auto', textAlign: 'right', fontSize: '10px', padding: '2px 5px' },
            }),
            h('span', { style: { width: '12px', opacity: 0.4, fontSize: '9px' } }, 'px'),
          )

        // Collapsed, the header summarises padding as top/right/bottom/left.
        // Same order as the rows above: top / bottom / left / right.
        const summary = ['top', 'bottom', 'left', 'right']
          .map((side) => read('padding', side) || '0')
          .join(' / ')

        // Ordered top, bottom, left, right — the way the value is read aloud,
        // rather than the CSS shorthand's top/right/bottom/left order.
        // Named after what the user sees rather than after CSS: `padding` is how
        // far the background extends past the text, `margin` is the gap to the
        // neighbouring block.
        const rows = [
          row('padding', 'top', '背景·上'),
          row('padding', 'bottom', '背景·下'),
          row('padding', 'left', '背景·左'),
          row('padding', 'right', '背景·右'),
          row('margin', 'top', '间距·上'),
          row('margin', 'bottom', '间距·下'),
          row('margin', 'left', '间距·左'),
          row('margin', 'right', '间距·右'),
        ]

        return h(
          'div',
          { style: { marginTop: '8px', paddingTop: '6px', borderTop: '1px dashed rgba(128,128,128,0.3)' } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => setBoxOpen((v) => !v),
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                width: '100%',
                padding: '2px 0',
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: '11px',
                textAlign: 'left',
              },
            },
            h('span', { style: { width: '9px', opacity: 0.6 } }, boxOpen ? '▾' : '▸'),
            h('span', { style: { opacity: 0.75 } }, '边距'),
            h(
              'span',
              { style: { marginLeft: 'auto', fontSize: '9px', opacity: 0.45, fontFamily: 'Consolas,monospace' } },
              boxOpen ? '' : summary,
            ),
          ),
          boxOpen ? h('div', { style: { marginTop: '5px' } }, rows) : null,
        )
      }

      const renderProps = () => {
        if (!selectedPath) {
          return h(
            'div',
            { style: { opacity: 0.55, lineHeight: 1.8 } },
            '点右侧页面里的任意元素，在这里改它的样式',
          )
        }

        const root = surfaceRef.current
        const el = root ? elementOf(selectedPath) : undefined

        // Child navigator: the block's own children, one row each.
        //
        // Listing every descendant flattened the page into noise — one <p> with
        // several text nodes appeared three times, and layout-only table cells
        // filled the rest. Only direct children that hold something the user can
        // actually edit are shown.
        let childList = null
        if (el) {
          const EDITABLE_TAGS = new Set(['section', 'span', 'p', 'h1', 'h2', 'img', 'table', 'div'])
          // A table's useful contents sit two levels down (table > tbody > tr >
          // td), so its cells are promoted into the list instead of the bare
          // table, which has nothing of its own to edit.
          const expand = (node) => {
            const tag = node.tagName.toLowerCase()
            if (tag === 'table') {
              return Array.from(node.querySelectorAll('td')).filter((td) =>
                (td.textContent ?? '').trim() || td.querySelector('img'),
              )
            }
            return [node]
          }
          const kids = Array.from(el.children)
            .flatMap(expand)
            .filter((node) => node.tagName.toLowerCase() === 'td' || EDITABLE_TAGS.has(node.tagName.toLowerCase()))
            .slice(0, 10)

          if (kids.length > 0) {
            childList = h(
              'div',
              {
                style: {
                  marginBottom: '8px',
                  paddingBottom: '6px',
                  borderBottom: '1px dashed rgba(128,128,128,0.3)',
                },
              },
              h('div', { style: { opacity: 0.6, marginBottom: '3px' } }, `包含 ${kids.length} 个子块`),
              ...kids.map((kid) => {
                const tag = kid.tagName.toLowerCase()
                // A table or a bare wrapper has no text of its own; label it by
                // its children count instead of by empty text.
                const own = (kid.textContent ?? '').replace(/\s+/g, ' ').trim()
                const label =
                  tag === 'img'
                    ? `图片${kid.getAttribute('alt') ? '·' + kid.getAttribute('alt') : ''}`
                    : own
                      ? own.slice(0, 14)
                      : kid.querySelector('img')
                        ? '图片'
                        : `区块(${kid.children.length})`
                return h(
                  'button',
                  {
                    key: byElement.get(kid) ?? tag + label,
                    type: 'button',
                    onClick: () => {
                      const id = byElement.get(kid)
                      if (id) setSelectedPath(id)
                    },
                    style: {
                      ...BTN,
                      display: 'flex',
                      gap: '5px',
                      alignItems: 'baseline',
                      width: '100%',
                      textAlign: 'left',
                      marginBottom: '2px',
                      overflow: 'hidden',
                    },
                    title: `${tag}: ${label}`,
                  },
                  h('span', { style: { fontSize: '9px', opacity: 0.45, flex: '0 0 auto' } }, roleHint(tag) || tag),
                  h(
                    'span',
                    { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    label,
                  ),
                )
              }),
            )
          }
        }

        // Where the selection sits, as a clickable trail. Each crumb jumps to
        // that ancestor, which is the fastest way out of a deep nesting.
        const crumbs = el ? buildBreadcrumb(el, root) : []
        const breadcrumb =
          crumbs.length > 1
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '1px',
                    marginBottom: '6px',
                    fontSize: '9px',
                    lineHeight: 1.6,
                  },
                },
                ...crumbs.flatMap((crumb, index) => {
                  const parts = []
                  if (index > 0) {
                    parts.push(h('span', { key: `sep${index}`, style: { opacity: 0.3 } }, '›'))
                  }
                  parts.push(
                    h(
                      'button',
                      {
                        key: crumb.id ?? `c${index}`,
                        type: 'button',
                        onClick: () => setSelectedPath(crumb.id ?? ''),
                        title: `<${crumb.tag}>`,
                        style: {
                          padding: '0 3px',
                          border: 'none',
                          borderRadius: '3px',
                          background: crumb.current ? 'rgba(36,123,191,.18)' : 'transparent',
                          color: crumb.current ? '#247bbf' : 'inherit',
                          opacity: crumb.current ? 1 : 0.55,
                          fontWeight: crumb.current ? 600 : 400,
                          cursor: 'pointer',
                          fontSize: '9px',
                          maxWidth: '88px',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        },
                      },
                      crumb.current ? crumb.label : `‹${crumb.label}›`,
                    ),
                  )
                  return parts
                }),
              )
            : null

        return h(
          React.Fragment,
          null,
          breadcrumb,
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '6px' } },
            h('div', { style: { fontWeight: 600, flex: '1 1 auto' } }, `<${selectedTag}>`),
            // Plain-language role, so a structural wrapper is not mistaken for
            // something that failed to load.
            roleHint(selectedTag)
              ? h(
                  'span',
                  {
                    style: {
                      fontSize: '9px',
                      padding: '1px 5px',
                      borderRadius: '3px',
                      background: 'rgba(128,128,128,0.18)',
                      opacity: 0.75,
                      whiteSpace: 'nowrap',
                    },
                  },
                  roleHint(selectedTag),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                title: '选中外面这一层',
                onClick: () => {
                  const r = surfaceRef.current
                  if (!r || !selectedPath) return
                  let parent = elementOf(selectedPath)?.parentElement
                  while (parent && parent !== r && !byElement.has(parent)) {
                    parent = parent.parentElement
                  }
                  if (!parent || parent === r || !byElement.has(parent)) {
                    setHitInfo('已经是最外层了')
                    return
                  }
                  setSelectedPath(byElement.get(parent) ?? '')
                },
                style: { ...BTN, padding: '2px 5px' },
              },
              '↑',
            ),
          ),
          childList,
          // The text field appears only where editing text cannot destroy
          // structure: an image's address, or a leaf that holds nothing but its
          // own text. A container says so instead of offering a field that
          // would flatten everything inside it.
          selectedTag === 'img'
            ? h(
                'div',
                { style: { marginBottom: '8px' } },
                h('div', { style: { opacity: 0.6, marginBottom: '2px' } }, '图片地址'),
                h('textarea', {
                  defaultValue: selectedText,
                  rows: 2,
                  onChange: (e) => applyText(e.target.value, false),
                  onBlur: () => commitText(),
                  style: { ...INPUT, resize: 'vertical', fontFamily: 'inherit' },
                }),
              )
            : el && isTextLeaf(el)
              ? h(
                  'div',
                  { style: { marginBottom: '8px' } },
                  h('div', { style: { opacity: 0.6, marginBottom: '2px' } }, '文字内容'),
                  // Uncontrolled on purpose. The menu is rebuilt whenever a
                  // piece of state changes, and a controlled field had its DOM
                  // replaced after every keystroke, which killed the caret.
                  // `defaultValue` seeds the text once; the element then owns it.
                  h('textarea', {
                    defaultValue: selectedText,
                    rows: 3,
                    onChange: (e) => applyText(e.target.value, false),
                    onBlur: () => commitText(),
                    onKeyDown: (e) => {
                      // Enter inserts a line break, the way it does in any text
                      // box; committing is what blur does, so there is no need to
                      // overload the key. Ctrl/Cmd+Enter asks for an explicit
                      // commit without leaving the field.
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault()
                        commitText()
                      }
                    },
                    style: { ...INPUT, resize: 'vertical', fontFamily: 'inherit' },
                  }),
                )
              : h(
                  'div',
                  {
                    style: {
                      marginBottom: '8px',
                      padding: '6px 8px',
                      borderRadius: '4px',
                      background: 'rgba(128,128,128,0.10)',
                      fontSize: '10px',
                      lineHeight: 1.6,
                      opacity: 0.7,
                    },
                  },
                  '这是容器，不能直接改文字。',
                  h(
                    'div',
                    { style: { marginTop: '2px', opacity: 0.85 } },
                    '想改文字：用下面的子块列表或面包屑，选到里面具体那段文字。',
                  ),
                ),
          selectedTag === 'img'
            ? h(
                'div',
                {
                  style: {
                    marginBottom: '10px',
                    paddingBottom: '8px',
                    borderBottom: '1px dashed rgba(128,128,128,0.3)',
                  },
                },
                h('div', { style: { opacity: 0.6, marginBottom: '3px' } }, '图片宽度'),
                h('input', {
                  type: 'range',
                  min: '10',
                  max: '100',
                  step: '1',
                  // Uncontrolled on purpose: the editor re-renders whenever `doc`
                  // changes, which would recreate this menu and snap a controlled
                  // thumb back to the old value mid-drag. `defaultValue` seeds it
                  // once per mount; the element then owns its own position.
                  defaultValue: String(parseFloat(imgWidth) || 100),
                  onChange: (e) => applyImageSize(e.target.value, false),
                  onMouseUp: (e) => commitImageSize(e.target.value),
                  onTouchEnd: (e) => commitImageSize(e.target.value),
                  onKeyUp: (e) => commitImageSize(e.target.value),
                  style: { width: '100%' },
                }),
                h(
                  'div',
                  { style: { display: 'flex', gap: '4px', alignItems: 'center', marginTop: '3px' } },
                  h('input', {
                    type: 'text',
                    // Uncontrolled: setImgWidth re-renders the menu, which would
                    // otherwise steal the caret on the first digit.
                    defaultValue: imgWidth,
                    placeholder: '百分比，如 80',
                    onChange: (e) => setImgWidth(e.target.value),
                    onBlur: (e) => applyImageSize(e.target.value),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter') applyImageSize(e.target.value)
                    },
                    style: INPUT,
                  }),
                  h('button', { type: 'button', onClick: () => applyImageSize('100'), style: BTN }, '满宽'),
                ),
              )
            : null,
          // Text properties only make sense on a run of text. On a container
          // they would restyle every child, so the group is replaced by a hint
          // pointing at the text inside.
          el && isContainer(el)
            ? h(
                'div',
                {
                  style: {
                    marginTop: '10px',
                    paddingTop: '5px',
                    borderTop: '1px solid rgba(128,128,128,0.22)',
                    fontSize: '10px',
                    lineHeight: 1.7,
                    opacity: 0.6,
                  },
                },
                h('div', { style: { fontWeight: 600, marginBottom: '2px' } }, '文字'),
                '这是容器，改文字要先进到里面的文字元素（用下面的子块列表或「下一级」）。',
              )
            : group('text', '文字', TEXT_FIELDS.map(panelRow)),
          // Always shown: a table cell aligning its content is the main use.
          group('align', '对齐', ALIGN_FIELDS.map(panelRow)),
          group(
            'box',
            '背景',
            h(
              React.Fragment,
              null,
              BOX_FIELDS.map(panelRow),
              buildBackgroundImage(),
              buildBoxEditor(),
            ),
          ),
          group('border', '边框', buildBorderEditor()),
        )
      }


      // The file list: what the editor shows before any article is opened.
      // A small content dialog: masked, centred, Enter confirms, Escape cancels.
      // Drawn by the plugin because `window.prompt` does nothing in this host.
      const promptDialog = promptState
        ? h(
            'div',
            {
              style: {
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,0.45)',
                zIndex: 10001,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              },
              onMouseDown: (e) => {
                if (e.target === e.currentTarget) setPromptState(null)
              },
            },
            h(
              'div',
              {
                style: {
                  width: '260px',
                  padding: '14px',
                  borderRadius: '10px',
                  background: '#22262d',
                  border: '1px solid #3a4049',
                  boxShadow: '0 12px 36px rgba(0,0,0,0.5)',
                  color: '#d2d7de',
                  fontSize: '12px',
                },
              },
              h('div', { style: { marginBottom: '8px', fontWeight: 600 } }, promptState.title),
              h('input', {
                autoFocus: true,
                value: promptState.value,
                onChange: (e) => setPromptState((prev) => (prev ? { ...prev, value: e.target.value } : prev)),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void promptState.onSubmit(promptState.value)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    setPromptState(null)
                  }
                },
                style: {
                  width: '100%',
                  boxSizing: 'border-box',
                  padding: '6px 8px',
                  borderRadius: '6px',
                  border: '1px solid #3a4049',
                  background: 'rgba(255,255,255,0.06)',
                  color: 'inherit',
                  fontSize: '12px',
                  outline: 'none',
                },
              }),
              h(
                'div',
                { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '12px' } },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setPromptState(null),
                    style: {
                      padding: '5px 14px',
                      borderRadius: '6px',
                      border: '1px solid #3a4049',
                      background: 'transparent',
                      color: 'inherit',
                      cursor: 'pointer',
                      fontSize: '12px',
                    },
                  },
                  '取消',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => void promptState.onSubmit(promptState.value),
                    style: {
                      padding: '5px 14px',
                      borderRadius: '6px',
                      border: '1px solid #247bbf',
                      background: '#247bbf',
                      color: '#fff',
                      cursor: 'pointer',
                      fontSize: '12px',
                    },
                  },
                  '确定',
                ),
              ),
            ),
          )
        : null

      // The text the code panel shows: the live document, or the draft being
      // edited in it. `codeDirty` marks a draft that differs from the document.
      const codeText = codeDraft === null ? doc : codeDraft
      const codeDirty = codeDraft !== null && codeDraft !== doc

      /** Keeps the coloured layer scrolled to wherever the textarea is. */
      const syncCodeScroll = () => {
        const box = codeBoxRef.current
        const layer = codeLayerRef.current
        if (!box || !layer) return
        // The layer sits on top with overflow hidden, so it follows the box by
        // translating its content rather than scrolling itself.
        layer.scrollTop = box.scrollTop
        layer.scrollLeft = box.scrollLeft
      }

      // Mirror the selection into the code panel: find its source range and
      // flash it. Runs on every selection change, so clicking a new element
      // moves the highlight.
      React.useEffect(() => {
        if (!selectedPath || phase !== 'ready') {
          setCodeHit(null)
          return
        }
        const root = surfaceRef.current
        const el = root ? elementOf(selectedPath) : undefined
        if (!root || !el) return
        const hit = locateElementInSource(root, el, doc)
        setCodeHit(hit ? { start: hit.start, end: hit.end, token: Date.now() } : null)
      }, [selectedPath, doc, phase])

      // Scroll the code panel to the highlighted range once it has rendered.
      //
      // The offset is measured from the rendered layer rather than computed from
      // the character offset: lines wrap, so "line number x line height" lands
      // in the wrong place for any paragraph long enough to wrap.
      React.useEffect(() => {
        if (!codeHit) return
        const box = codeBoxRef.current
        const layer = codeLayerRef.current
        if (!box || !layer) return
        const mark = layer.querySelector('[data-code-hit]')
        if (!mark) return
        const layerRect = layer.getBoundingClientRect()
        const markRect = mark.getBoundingClientRect()
        // Where the mark sits inside the scrollable content.
        const contentTop = markRect.top - layerRect.top + layer.scrollTop
        box.scrollTop = Math.max(0, contentTop - layer.clientHeight / 3)
        syncCodeScroll()
      }, [codeHit, codeText])

      // Import dialog: a plain list of the folder's .html files. Each row is a
      // button, so clicking one imports it and closes the dialog.
      /**
       * The userscript that pushes the WeChat editor's content here.
       *
       * Generated rather than shipped as a fixed file: the DSH port changes
       * between launches, so the script must post to whatever port this window
       * is served from.
       */
      /**
       * Polls for a push so one that arrives while the panel is closed still
       * reaches the user.
       *
       * The first tick only records the current timestamp: a push left over from
       * a previous session must not pop up unasked. Every later change of `at`
       * means a fresh push.
       */
      React.useEffect(() => {
        let lastAt = 0
        let primed = false
        let stopped = false
        const tick = async () => {
          if (stopped) return
          try {
            const response = await fetch(`${PUSH_ROUTE}?t=${Date.now()}`, { cache: 'no-store' })
            const result = await response.json()
            if (!result?.ok || !result?.exists) return
            if (!primed) {
              lastAt = result.at
              primed = true
              return
            }
            if (result.at !== lastAt) {
              lastAt = result.at
              setPushNotice(result)
              setPushConfirm(false)
            }
          } catch (err) {
            // A restarting DSH or closed service: the next tick retries.
          }
        }
        void tick()
        const timer = setInterval(() => void tick(), 2000)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [])

      /** Applies the pending push: overwrite the open file, or save as new. */
      const adoptPush = React.useCallback(
        async (mode) => {
          const notice = pushNotice
          if (!notice) return
          setPushBusy(true)
          try {
            const response = await fetch(`${PUSH_ROUTE}-adopt`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                mode,
                html: notice.html,
                currentHtml: doc,
                file: openedFile || '',
              }),
            })
            const result = await response.json()
            if (!result?.ok) throw new Error(result?.message ?? '操作失败')
            setPushNotice(null)
            setPushConfirm(false)
            if (mode === 'overwrite') {
              setDoc(notice.html)
              setSavedDoc(notice.html)
              setHistory([])
              setFuture([])
              setSelectedPath('')
              setSelectedStyle({})
              setSelectedText('')
              setPhase('ready')
              setHitInfo(result.backup ? `已覆盖，原内容备份为 ${result.backup}` : '已覆盖')
            } else {
              await openFile(result.file)
              setHitInfo('已另存为 ' + result.file)
            }
          } catch (err) {
            setHitInfo('导入失败：' + String(err?.message ?? err))
          } finally {
            setPushBusy(false)
          }
        },
        [pushNotice, doc, openedFile, openFile],
      )

      const buildUserscript = (port = PUSH_PORT) => {
        const endpoint = `http://127.0.0.1:${port}${PUSH_POST_PATH}`
        return [
          '// ==UserScript==',
          '// @name         微信编辑器 → 公众号排版',
          '// @namespace    dsh-wechat-typeset',
          '// @version      1.0.0',
          '// @description  把公众号编辑器里的内容推送到 DSH 的公众号排版',
          '// @match        https://mp.weixin.qq.com/*',
          '// @grant        none',
          '// ==/UserScript==',
          '(function () {',
          "  'use strict'",
          `  var ENDPOINT = '${endpoint}'`,
          '',
          '  function grab() {',
          '    // WeChat keeps several editable fields (title, digest, body). The body',
          '    // is the one with the most markup, so take the longest candidate rather',
          '    // than whichever happens to come first in the DOM.',
          "    var best = ''",
          '    function scan(doc) {',
          '      var nodes = doc.querySelectorAll(',
          "        '[contenteditable=\"true\"], [contenteditable=\"\"]'",
          '      )',
          '      for (var i = 0; i < nodes.length; i++) {',
          "        var markup = nodes[i].innerHTML || ''",
          '        if (markup.length > best.length) best = markup',
          '      }',
          '    }',
          '    scan(document)',
          "    var frames = document.querySelectorAll('iframe')",
          '    for (var f = 0; f < frames.length; f++) {',
          '      try {',
          '        var doc = frames[f].contentDocument',
          '        if (doc) scan(doc)',
          '      } catch (e) {',
          '        // Cross-origin frame: nothing readable in it.',
          '      }',
          '    }',
          '    if (best) return best',
          "    var box = document.querySelector('.edui-body-container')",
          '    if (box) return box.innerHTML',
          "    return ''",
          '  }',
          '',
          '  function ensure() {',
          "    if (document.getElementById('dsh-push')) return",
          "    var b = document.createElement('button')",
          "    b.id = 'dsh-push'",
          "    b.textContent = '→ 转到公众号排版'",
          "    b.style.cssText = 'position:fixed;right:18px;bottom:88px;z-index:999999;padding:9px 14px;border:0;border-radius:8px;background:#07c160;color:#fff;font-size:14px;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)'",
          '    b.onclick = function () {',
          '      var html = grab()',
          "      if (!html) { alert('没有找到编辑器内容'); return }",
          '      fetch(ENDPOINT, {',
          "        method: 'POST',",
          "        headers: { 'content-type': 'application/json' },",
          '        body: JSON.stringify({ html: html, capturedAt: new Date().toISOString(), pageUrl: location.href }),',
          '      })',
          '        .then(function (r) { return r.json() })',
          '        .then(function (d) {',
          '          if (d && d.ok) {',
          "            b.textContent = '✓ 已推送'",
          "            setTimeout(function () { b.textContent = '→ 转到公众号排版' }, 1500)",
          '          } else {',
          "            alert('服务器拒绝：' + (d && d.message ? d.message : '未知原因'))",
          '          }',
          '        })',
          "        .catch(function (e) { alert('推送失败：' + e.message) })",
          '    }',
          '    document.body.appendChild(b)',
          '  }',
          '  setInterval(ensure, 1500)',
          '})()',
        ].join('\n')
      }

      /** Reads the last push so the panel can show it. */
      const refreshPush = React.useCallback(async () => {
        try {
          const response = await fetch(`${PUSH_ROUTE}?t=${Date.now()}`, { cache: 'no-store' })
          const result = await response.json()
          setPushInfo(result)
        } catch (err) {
          setPushInfo({ ok: false, message: String(err?.message ?? err) })
        }
      }, [])

      const copyUserscript = React.useCallback(async () => {
        try {
          await navigator.clipboard.writeText(buildUserscript(pushPortInput))
          setPushCopied(true)
          setTimeout(() => setPushCopied(false), 1500)
        } catch (err) {
          setHitInfo('复制脚本失败：' + String(err?.message ?? err))
        }
      }, [pushPortInput])

      const pushPanel = pushOpen
        ? h(
            'div',
            {
              style: {
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,0.55)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: 10002,
              },
              onMouseDown: (event) => {
                if (event.target === event.currentTarget) setPushOpen(false)
              },
            },
            h(
              'div',
              {
                style: {
                  width: 'min(560px, calc(100% - 32px))',
                  maxHeight: 'calc(100% - 48px)',
                  display: 'flex',
                  flexDirection: 'column',
                  background: '#22262d',
                  color: '#d2d7de',
                  border: '1px solid rgba(128,128,128,0.35)',
                  borderRadius: '8px',
                  boxShadow: '0 18px 48px rgba(0,0,0,0.6)',
                  overflow: 'hidden',
                },
              },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '10px 14px',
                    borderBottom: '1px solid rgba(128,128,128,0.22)',
                    flex: '0 0 auto',
                  },
                },
                h('span', { style: { fontSize: '12px', fontWeight: 600 } }, '读取后台草稿'),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setPushOpen(false),
                    style: { ...BTN, padding: '2px 8px', marginLeft: 'auto' },
                  },
                  '关闭',
                ),
              ),
              h(
                'div',
                {
                  style: {
                    padding: '10px 14px',
                    overflow: 'auto',
                    fontSize: '11px',
                    lineHeight: 1.7,
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      opacity: pushInfo?.exists ? 1 : 0.85,
                      color: pushInfo?.exists ? '#4ade80' : 'inherit',
                      fontWeight: pushInfo?.exists ? 600 : 400,
                    },
                  },
                  pushInfo == null
                    ? '读取状态中…'
                    : pushInfo.exists
                      ? `✓ 已收到推送：${pushInfo.chars} 字符 · ${new Date(pushInfo.at).toLocaleString()}`
                      : '还没有收到推送',
                ),
                h(
                  'div',
                  { style: { marginTop: '8px', display: 'flex', alignItems: 'center', gap: '6px' } },
                  h('span', { style: { opacity: 0.7 } }, '端口'),
                  h('input', {
                    type: 'number',
                    value: pushPortInput,
                    onChange: (e) => setPushPortInput(e.target.value),
                    style: {
                      width: '76px',
                      background: '#12151a',
                      color: '#d2d7de',
                      border: '1px solid rgba(128,128,128,0.35)',
                      borderRadius: '4px',
                      padding: '2px 6px',
                      fontSize: '11px',
                    },
                  }),
                  h(
                    'span',
                    { style: { opacity: 0.65 } },
                    `当前 DSH 端口 ${window.location.port || '未知'}，8899 不通时可改成它`,
                  ),
                ),
                h(
                  'div',
                  { style: { marginTop: '4px', opacity: 0.7 } },
                  '接收地址：',
                  h('code', null, `http://127.0.0.1:${pushPortInput}${PUSH_POST_PATH}`),
                ),
                h(
                  'div',
                  { style: { marginTop: '10px' } },
                  h(
                    'div',
                    {
                      style: {
                        display: 'flex',
                        gap: '6px',
                        alignItems: 'center',
                        marginBottom: '6px',
                      },
                    },
                    h('span', { style: { fontWeight: 600 } }, '油猴脚本'),
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => void copyUserscript(),
                        style: { ...BTN, padding: '2px 8px' },
                      },
                      pushCopied ? '已复制' : '复制脚本',
                    ),
                    h(
                      'span',
                      { style: { opacity: 0.6 } },
                      '装到 Tampermonkey 后，微信编辑器右下角会出现推送按钮',
                    ),
                  ),
                  h('textarea', {
                    readOnly: true,
                    spellCheck: false,
                    value: buildUserscript(pushPortInput),
                    style: {
                      width: '100%',
                      height: '220px',
                      boxSizing: 'border-box',
                      resize: 'vertical',
                      background: '#12151a',
                      color: '#c8d0d8',
                      border: '1px solid rgba(128,128,128,0.3)',
                      borderRadius: '5px',
                      padding: '8px',
                      fontFamily: 'Consolas, Menlo, monospace',
                      fontSize: '10px',
                      lineHeight: 1.5,
                    },
                  }),
                ),
              ),
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    gap: '8px',
                    padding: '10px 14px',
                    borderTop: '1px solid rgba(128,128,128,0.22)',
                    flex: '0 0 auto',
                  },
                },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => void refreshPush(),
                    style: { ...BTN, padding: '3px 12px' },
                  },
                  '刷新状态',
                ),
              ),
            ),
          )
        : null

      /**
       * The popup shown when a push arrives.
       *
       * Overwrite is a two-step action: the first click arms it, the second
       * confirms. That is deliberate — replacing the open document is the one
       * destructive path here, even with the backup the host writes first.
       */
      const pushPrompt = pushNotice
        ? h(
            'div',
            {
              style: {
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,0.55)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: 10003,
              },
            },
            h(
              'div',
              {
                style: {
                  width: 'min(460px, calc(100% - 32px))',
                  background: '#22262d',
                  color: '#d2d7de',
                  border: '1px solid rgba(128,128,128,0.35)',
                  borderRadius: '8px',
                  boxShadow: '0 18px 48px rgba(0,0,0,0.6)',
                  overflow: 'hidden',
                },
              },
              h(
                'div',
                {
                  style: {
                    padding: '12px 16px',
                    borderBottom: '1px solid rgba(128,128,128,0.22)',
                    fontSize: '12px',
                    fontWeight: 600,
                  },
                },
                '接收到微信编辑器推送',
              ),
              h(
                'div',
                { style: { padding: '12px 16px', fontSize: '11px', lineHeight: 1.8 } },
                h('div', null, `内容：${pushNotice.chars} 字符`),
                h(
                  'div',
                  { style: { opacity: 0.7 } },
                  `时间：${new Date(pushNotice.at).toLocaleString()}`,
                ),
                pushConfirm
                  ? h(
                      'div',
                      { style: { marginTop: '8px', color: '#e0b054' } },
                      '⚠ 覆盖会用推送内容替换当前画布；当前内容会先备份成「备份-…html」。再点一次「确认覆盖」。',
                    )
                  : h(
                      'div',
                      { style: { marginTop: '8px', opacity: 0.7 } },
                      '选择覆盖当前画布，还是另存为新文档。',
                    ),
              ),
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    gap: '8px',
                    padding: '12px 16px',
                    borderTop: '1px solid rgba(128,128,128,0.22)',
                  },
                },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      setPushNotice(null)
                      setPushConfirm(false)
                    },
                    style: { ...BTN, padding: '3px 12px' },
                  },
                  '取消',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: pushBusy,
                    onClick: () => void adoptPush('new'),
                    style: { ...BTN, padding: '3px 12px' },
                  },
                  '新建文档',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: pushBusy,
                    onClick: () => {
                      if (!pushConfirm) {
                        setPushConfirm(true)
                        return
                      }
                      void adoptPush('overwrite')
                    },
                    style: {
                      ...(pushConfirm
                        ? { ...BTN, background: '#c04a3a', borderColor: '#c04a3a', color: '#fff' }
                        : BTN),
                      padding: '3px 14px',
                      marginLeft: 'auto',
                      fontWeight: 600,
                    },
                  },
                  pushConfirm ? '确认覆盖' : '覆盖当前',
                ),
              ),
            ),
          )
        : null

      const importPanel = importOpen
        ? h(
            'div',
            {
              style: {
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,0.55)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: 10002,
              },
              onMouseDown: (event) => {
                if (event.target === event.currentTarget) setImportOpen(false)
              },
            },
            h(
              'div',
              {
                style: {
                  width: 'min(520px, calc(100% - 32px))',
                  maxHeight: 'calc(100% - 64px)',
                  display: 'flex',
                  flexDirection: 'column',
                  background: '#22262d',
                  color: '#d2d7de',
                  border: '1px solid rgba(128,128,128,0.35)',
                  borderRadius: '8px',
                  boxShadow: '0 18px 48px rgba(0,0,0,0.6)',
                },
              },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '10px 14px',
                    borderBottom: '1px solid rgba(128,128,128,0.22)',
                    flex: '0 0 auto',
                  },
                },
                h('span', { style: { fontSize: '12px', fontWeight: 600 } }, '导入已有 HTML'),
                importPath
                  ? h(
                      'button',
                      {
                        type: 'button',
                        title: '返回上一级',
                        onClick: () => void loadImportDir(importParent),
                        style: { ...BTN, padding: '2px 8px' },
                      },
                      '↑ 上级',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    title: '从盘符开始',
                    onClick: () => void loadImportDir(''),
                    style: { ...BTN, padding: '2px 8px' },
                  },
                  '盘符',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setImportOpen(false),
                    style: { ...BTN, marginLeft: 'auto', padding: '2px 10px' },
                  },
                  '关闭',
                ),
              ),
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '6px 12px',
                    borderBottom: '1px solid rgba(128,128,128,0.12)',
                    flex: '0 0 auto',
                  },
                },
                h('input', {
                  type: 'text',
                  value: importTyped,
                  placeholder: '输入目录路径后回车，例如 D:\\某处\\推文',
                  spellCheck: false,
                  onChange: (event) => setImportTyped(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    const next = importTyped.trim()
                    if (next !== '') void loadImportDir(next)
                  },
                  style: {
                    flex: '1 1 auto',
                    minWidth: 0,
                    padding: '4px 8px',
                    borderRadius: '5px',
                    border: '1px solid rgba(128,128,128,0.35)',
                    background: 'rgba(0,0,0,0.25)',
                    color: 'inherit',
                    fontSize: '11px',
                    outline: 'none',
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      const next = importTyped.trim()
                      if (next !== '') void loadImportDir(next)
                    },
                    style: { ...BTN, padding: '3px 10px' },
                  },
                  '前往',
                ),
              ),
              h(
                'div',
                { style: { overflow: 'auto', padding: '6px', flex: '1 1 auto', minHeight: 0 } },
                importError
                  ? h(
                      'div',
                      { style: { padding: '14px', fontSize: '11px', color: '#e08a5a' } },
                      importError,
                    )
                  : h(
                      React.Fragment,
                      null,
                      importPath !== ''
                        ? h(
                            'div',
                            {
                              title: importPath,
                              style: {
                                padding: '2px 10px 6px',
                                fontSize: '10px',
                                opacity: 0.5,
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              },
                            },
                            importPath,
                          )
                        : null,
                      ...importDirs.map((folder) =>
                        h(
                          'button',
                          {
                            key: 'dir-' + folder.path,
                            type: 'button',
                            onClick: () => void loadImportDir(folder.path),
                            style: {
                              display: 'block',
                              width: '100%',
                              textAlign: 'left',
                              padding: '7px 10px',
                              marginBottom: '2px',
                              borderRadius: '5px',
                              border: 'none',
                              background: 'transparent',
                              color: 'inherit',
                              cursor: 'pointer',
                              fontSize: '11px',
                            },
                            onMouseEnter: (e) => {
                              e.currentTarget.style.background = 'rgba(36,123,191,0.22)'
                            },
                            onMouseLeave: (e) => {
                              e.currentTarget.style.background = 'transparent'
                            },
                          },
                          '📁 ' + folder.name,
                        ),
                      ),
                      importDirs.length === 0 && importList.length === 0
                        ? h(
                            'div',
                            { style: { padding: '14px', fontSize: '11px', opacity: 0.6 } },
                            importPath === '' ? '没有可用盘符' : '没有子文件夹或 .html 文件',
                          )
                        : null,
                      ...importList.map((file) =>
                        h(
                          'button',
                          {
                            key: file.path,
                            type: 'button',
                            onClick: () => void confirmImport(file),
                            style: {
                              display: 'block',
                              width: '100%',
                              textAlign: 'left',
                              padding: '7px 10px',
                              marginBottom: '2px',
                              borderRadius: '5px',
                              border: 'none',
                              background: 'transparent',
                              color: 'inherit',
                              cursor: 'pointer',
                              fontSize: '11px',
                            },
                            onMouseEnter: (e) => {
                              e.currentTarget.style.background = 'rgba(36,123,191,0.22)'
                            },
                            onMouseLeave: (e) => {
                              e.currentTarget.style.background = 'transparent'
                            },
                          },
                          h('div', { style: { marginBottom: '1px' } }, file.name),
                          h(
                            'div',
                            { style: { fontSize: '10px', opacity: 0.5 } },
                            `${Math.round(file.size / 1024)} KB`,
                          ),
                        ),
                      ),
                    ),
              ),
            ),
          )
        : null


      /**
       * Copies the article as rich text from the editor itself.
       *
       * Four attempts shaped this:
       *  - raw source: styles survive but the platform's defaults (`box-sizing`,
       *    cell padding/outline, the zeroed reset) are missing, so the layout
       *    arrives scrambled;
       *  - rendered DOM: perfect visuals, but the browser inlines every computed
       *    property — transitions, `-webkit-*` — and WeChat's preview discards
       *    that noise wholesale;
       *  - everything computed: measurung the rendered tree turns `width:100%`
       *    into a fixed pixel width, freezing the article into a narrow strip;
       *  - raw source + guessed defaults: width is right but the guess misses
       *    `box-sizing` and other platform rules, so it is still scrambled.
       * The working shape: render with the platform CSS and inline its computed
       * values, but never the dimensions or line-height — those stay as the
       * source declared them (`100%`, relative line-heights), while spacing,
       * borders, colours and fonts come out exactly as the platform renders them.
       */
      const copyEditorRich = React.useCallback(async () => {
        // Carried over from the computed style. Three groups are deliberately
        // absent:
        //  - dimensions and line-height, which must keep the source's relative
        //    form (`100%`, unitless line-heights);
        //  - horizontal margins, because `auto` is resolved against this
        //    canvas's width and would freeze a centred block off-centre in
        //    WeChat's wider editor. Keeping the source's `auto` lets WeChat
        //    centre it against its own container.
        const INLINE_PROPS = [
          'display',
          'box-sizing',
          'margin-top',
          'margin-bottom',
          'padding-top',
          'padding-right',
          'padding-bottom',
          'padding-left',
          'border-top-width',
          'border-right-width',
          'border-bottom-width',
          'border-left-width',
          'border-top-style',
          'border-right-style',
          'border-bottom-style',
          'border-left-style',
          'border-top-color',
          'border-right-color',
          'border-bottom-color',
          'border-left-color',
          'border-radius',
          'background-color',
          'background-image',
          'background-position',
          'background-size',
          'background-repeat',
          'float',
          'clear',
          'font-size',
          'font-family',
          'font-weight',
          'font-style',
          'color',
          'letter-spacing',
          'text-align',
          'text-decoration',
          'text-indent',
          'white-space',
          'word-break',
          'overflow-wrap',
          'vertical-align',
          'table-layout',
          'border-collapse',
          'list-style-type',
          'opacity',
        ]

        const canvasId = 'dsh-copy-canvas'
        const style = document.createElement('style')
        style.setAttribute('data-dsh-copy', '')
        // Rewrite both selectors so the temporary rules never touch the editor.
        style.textContent = SCOPED_WECHAT_CSS.split('#studio-canvas')
          .join('#' + canvasId)
          .split('.msg-content')
          .join('#' + canvasId)
        const host = document.createElement('div')
        host.id = canvasId
        host.setAttribute('aria-hidden', 'true')
        // In the viewport but transparent: laid out so computed styles resolve,
        // invisible to the user, and removed in the same task.
        host.style.cssText =
          'position:fixed;left:0;top:0;width:375px;padding:20px 13px;' +
          'box-sizing:border-box;background:#fff;opacity:0;pointer-events:none;z-index:-1;'
        host.innerHTML = doc
        document.head.appendChild(style)
        document.body.appendChild(host)
        try {
          const clone = host.cloneNode(true)
          const srcEls = [host, ...host.querySelectorAll('*')]
          const dstEls = [clone, ...clone.querySelectorAll('*')]
          for (let i = 0; i < srcEls.length; i += 1) {
            const cs = window.getComputedStyle(srcEls[i])
            const decls = []
            for (const prop of INLINE_PROPS) {
              const value = cs.getPropertyValue(prop)
              if (value) decls.push(prop + ':' + value)
            }
            // Keep the source's own declarations as the base: anything not
            // listed above (width, height, line-height, …) survives untouched.
            const own = (dstEls[i].getAttribute('style') || '').replace(/[;\s]+$/, '')
            dstEls[i].setAttribute('style', own ? own + ';' + decls.join(';') : decls.join(';'))
          }
          const html = clone.innerHTML
          const item = new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([host.textContent || ''], { type: 'text/plain' }),
          })
          await navigator.clipboard.write([item])
          setEditorCopied(true)
          setTimeout(() => setEditorCopied(false), 1500)
          setHitInfo('已复制富文本，粘到公众号编辑器即可')
        } catch (err) {
          setHitInfo('复制富文本失败：' + String(err?.message ?? err))
        } finally {
          host.remove()
          style.remove()
        }
      }, [doc])

      if (phase === 'list') {
        const fmtTime = (ms) => {
          const d = new Date(ms)
          const pad = (n) => String(n).padStart(2, '0')
          return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
        }
        const fmtSize = (bytes) => `${Math.max(1, Math.round(bytes / 1024))} KB`


        const actionGroup = (file) =>
          h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'stretch',
                height: '22px',
                borderRadius: '5px',
                overflow: 'hidden',
                border: '1px solid rgba(128,128,128,0.35)',
                flex: '0 0 auto',
              },
            },
            ...[
              [
                '打开所在路径',
                '在资源管理器中打开',
                async () => {
                  // External entries carry an absolute path; passing only the
                  // basename would resolve inside the article folder and miss.
                  const result = await runAction({ do: 'reveal', name: file.path || file.name })
                  // Surface what actually ran, so "nothing happened" is diagnosable
                  // instead of silent.
                  if (result?.ok) {
                    setHitInfo('已在资源管理器打开：' + (result.target ?? ''))
                  }
                },
                false,
              ],
              [
                '从列表中移除',
                '只从列表移除，文件本身保留在磁盘上',
                async () => {
                  const confirmed = window.confirm?.(`从列表移除「${file.name}」？\n\n文件本身不会被删除。`)
                  if (!confirmed) return
                  const result = await runAction({ do: 'delete', name: file.path || file.name })
                  if (result) setHitInfo(`已从列表移除：${file.name}`)
                },
                true,
              ],
            ].map(([label, title, onClick, danger], index) =>
              h(
                'button',
                {
                  key: label,
                  type: 'button',
                  title,
                  onClick: (e) => {
                    e.stopPropagation()
                    onClick()
                  },
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    padding: '0 8px',
                    border: 'none',
                    borderLeft: index === 0 ? 'none' : '1px solid rgba(128,128,128,0.25)',
                    background: 'transparent',
                    color: danger ? '#e8873a' : 'inherit',
                    cursor: 'pointer',
                    fontSize: '10px',
                    lineHeight: 1,
                    whiteSpace: 'nowrap',
                    opacity: 0.75,
                  },
                  onMouseEnter: (e) => {
                    e.currentTarget.style.background = 'rgba(128,128,128,0.18)'
                    e.currentTarget.style.opacity = '1'
                  },
                  onMouseLeave: (e) => {
                    e.currentTarget.style.background = 'transparent'
                    e.currentTarget.style.opacity = '0.75'
                  },
                },
                label,
              ),
            ),
          )

        return h(
          React.Fragment,
          null,
          importPanel,
          h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
          promptDialog,
          h(
            'div',
            {
              style: {
                padding: '8px 12px',
                borderBottom: '1px solid rgba(128,128,128,0.24)',
                fontSize: '12px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flex: '0 0 auto',
              },
            },
            h('span', { style: { fontWeight: 600 } }, '我的推文'),
            h('span', { style: { opacity: 0.5, fontSize: '11px' } }, `${files.length} 个文件`),
          ),
          filesError
            ? h(
                'div',
                { style: { padding: '20px', fontSize: '12px', color: '#b3562a', whiteSpace: 'pre-wrap' } },
                '读取目录失败：' + filesError,
              )
            : h(
                'div',
                { style: { flex: '1 1 auto', overflow: 'auto', padding: '6px' } },
                files.map((file) =>
                  h(
                    'div',
                    {
                      key: file.name,
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: '2px',
                        padding: '6px 8px',
                        marginBottom: '4px',
                        borderRadius: '6px',
                        border: '1px solid rgba(128,128,128,0.2)',
                        fontSize: '12px',
                      },
                      onMouseEnter: (e) => {
                        e.currentTarget.style.background = 'rgba(36,123,191,0.10)'
                      },
                      onMouseLeave: (e) => {
                        e.currentTarget.style.background = 'transparent'
                      },
                    },
                    // The name is the click target: opening a file must not be
                    // triggered by reaching for one of the action icons.
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => void openFile(file.external ? file.path || file.name : file.name),
                        style: {
                          flex: '1 1 auto',
                          minWidth: 0,
                          padding: '2px 2px',
                          border: 'none',
                          background: 'transparent',
                          color: 'inherit',
                          cursor: 'pointer',
                          textAlign: 'left',
                          fontSize: '12px',
                        },
                      },
                      h(
                        'div',
                        {
                          style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                          title: file.external ? file.path || file.name : file.name,
                        },
                        file.name,
                        // Files imported from another folder keep their own
                        // absolute path; without a marker the list reads as if
                        // every row lived in the default directory above.
                        file.external
                          ? h(
                              'span',
                              {
                                style: {
                                  marginLeft: '6px',
                                  padding: '1px 4px',
                                  borderRadius: '3px',
                                  fontSize: '9px',
                                  background: 'rgba(224,176,84,0.2)',
                                  color: '#e0b054',
                                  verticalAlign: 'middle',
                                },
                              },
                              '外部',
                            )
                          : null,
                      ),
                      h(
                        'div',
                        { style: { opacity: 0.5, fontSize: '10px', marginTop: '2px' } },
                        `${fmtTime(file.mtime)} · ${fmtSize(file.bytes)}`,
                      ),
                      // The row's own path: files imported from elsewhere keep
                      // their absolute one, so the list no longer needs a shared
                      // directory line above it.
                      h(
                        'div',
                        {
                          style: {
                            opacity: 0.4,
                            fontSize: '9px',
                            marginTop: '1px',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          },
                          title: file.external ? file.path || file.name : folder ? folder + '\\' + file.name : file.name,
                        },
                        file.external ? file.path || file.name : folder ? folder + '\\' + file.name : file.name,
                      ),
                    ),
                    actionGroup(file),
                  ),
                ),
                // The create tile sits in the list flow, matching the row width.
                h(
                  'div',
                  { style: { display: 'flex', gap: '6px', marginBottom: '4px' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => {
                        setPromptState({
                          title: '新建推文',
                          value: '未命名',
                          onSubmit: async (title) => {
                            setPromptState(null)
                            const result = await runAction({ do: 'new', title })
                            if (result) setHitInfo(`已新建「${result.name}」`)
                          },
                        })
                      },
                      style: {
                        flex: '1 1 0',
                        padding: '14px 10px',
                        borderRadius: '6px',
                        border: '1px dashed rgba(128,128,128,0.5)',
                        background: 'transparent',
                        color: 'inherit',
                        cursor: 'pointer',
                        fontSize: '12px',
                        opacity: 0.7,
                        whiteSpace: 'nowrap',
                      },
                      onMouseEnter: (e) => {
                        e.currentTarget.style.opacity = '1'
                        e.currentTarget.style.borderColor = '#247bbf'
                        e.currentTarget.style.color = '#247bbf'
                      },
                      onMouseLeave: (e) => {
                        e.currentTarget.style.opacity = '0.7'
                        e.currentTarget.style.borderColor = 'rgba(128,128,128,0.5)'
                        e.currentTarget.style.color = 'inherit'
                      },
                    },
                    '+ 新建一个推文',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => {
                        void openImport()
                      },
                      style: {
                        flex: '1 1 0',
                        padding: '14px 10px',
                        borderRadius: '6px',
                        border: '1px dashed rgba(128,128,128,0.5)',
                        background: 'transparent',
                        color: 'inherit',
                        cursor: 'pointer',
                        fontSize: '12px',
                        opacity: 0.7,
                        whiteSpace: 'nowrap',
                      },
                      onMouseEnter: (e) => {
                        e.currentTarget.style.opacity = '1'
                        e.currentTarget.style.borderColor = '#247bbf'
                        e.currentTarget.style.color = '#247bbf'
                      },
                      onMouseLeave: (e) => {
                        e.currentTarget.style.opacity = '0.7'
                        e.currentTarget.style.borderColor = 'rgba(128,128,128,0.5)'
                        e.currentTarget.style.color = 'inherit'
                      },
                    },
                    '+ 导入',
                  ),
                ),
              ),
          // The list page needs its own status line: it returns before the
          // editor one is defined, so file-action feedback had nowhere to show.
          hitInfo
            ? h(
                'div',
                {
                  style: {
                    flex: '0 0 auto',
                    padding: '5px 12px',
                    borderTop: '1px solid rgba(128,128,128,0.18)',
                    background: 'rgba(128,128,128,0.05)',
                    fontSize: '11px',
                    opacity: 0.8,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  },
                },
                hitInfo,
              )
            : null,
          ),
        )
      }

      if (phase !== 'ready') {
        return h(
          'div',
          { style: { padding: '32px 20px', textAlign: 'center', fontSize: '13px', opacity: 0.7 } },
          phase === 'error' ? '读取失败：' + error : '正在读取…',
        )
      }

      // The right-click menu is positioned relative to the viewport and drawn
      // above everything in the editor.
      // The right-click menu carries the whole property editor, so an element can
      // be inspected and changed without leaving the spot being clicked.
      const menuPanel = menu
        ? h(
            'div',
            {
              style: (() => {
                // Fit the menu inside the viewport at the click point: measure
                // the room below and above the pointer, open downward when the
                // lower half has more space, and cap the height to that room so
                // the list scrolls instead of running off screen.
                // A generous margin keeps the edge visible: with a flush fit the
                // user cannot tell a clipped list from a finished one.
                const MARGIN = 20
                const WIDTH = 246
                const below = window.innerHeight - menu.y - MARGIN
                const above = menu.y - MARGIN
                const openUp = below < 320 && above > below

                // The available room decides both the cap and the anchor: opening
                // upward, the menu hangs off the cursor, so its height is bounded
                // by the space above it — using the vertical extent here instead
                // would push it off the bottom of the screen.
                const room = Math.max(180, openUp ? above : below)
                const height = Math.min(room - 8, openUp ? above - 8 : below - 8, window.innerHeight - MARGIN * 2 - 8)
                const left = Math.min(menu.x, Math.max(MARGIN, window.innerWidth - WIDTH - MARGIN))
                const top = openUp
                  ? Math.max(MARGIN, menu.y - height)
                  : Math.min(menu.y, Math.max(MARGIN, window.innerHeight - MARGIN - height))
                return {
                  position: 'fixed',
                  left: `${left}px`,
                  top: `${top}px`,
                  zIndex: 9999,
                  width: `${WIDTH}px`,
                  maxHeight: `${height}px`,
                  overflowY: 'auto',
                  overflowX: 'hidden',
                  overscrollBehavior: 'contain',
                  padding: '6px',
                  borderRadius: '8px',
                  // Dark to match the article's palette and to sit clearly above
                  // the pale editor as an overlay rather than part of the page.
                  background: '#22262d',
                  border: '1px solid #3a4049',
                  boxShadow: '0 8px 28px rgba(0,0,0,0.45)',
                  fontSize: '11px',
                  color: '#d2d7de',
                  colorScheme: 'dark',
                }
              })(),
              className: 'dsh-wechat-typeset-menu',
              ref: menuRef,
              onMouseDown: (e) => e.stopPropagation(),
              onWheel: (e) => e.stopPropagation(),
              onContextMenu: (e) => e.preventDefault(),
            },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                  paddingBottom: '5px',
                  marginBottom: '5px',
                  borderBottom: '1px solid #3a4049',
                },
              },
              h('div', { style: { flex: '1 1 auto', opacity: 0.6, fontSize: '10px' } }, `<${menu.tag}>`),
            ),
            // Structural actions sit at the very top: move, then delete. They
            // are the ones used repeatedly while arranging the page, so they
            // must not be buried under a long property list.
            h(
              'div',
              {
                style: {
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: '4px',
                  marginBottom: '6px',
                },
              },
              h(
                'button',
                {
                  type: 'button',
                  title: '进入移动模式，拖动元素到任意位置',
                  onClick: () => {
                    setMenu(null)
                    setMoveMode(true)
                    setHitInfo('移动模式：拖动绿色把手，完成后点「保存位置」')
                  },
                  style: {
                    ...menuItem(),
                    textAlign: 'center',
                    padding: '5px 0',
                    border: '1px solid rgba(46,158,91,0.6)',
                    background: 'rgba(46,158,91,0.12)',
                    color: '#4ec27f',
                    // Two equal halves: 移动元素 | 删除元素.
                    gridColumn: 'span 1',
                  },
                },
                '移动元素',
              ),
              h(
                'button',
                {
                  type: 'button',
                  title: '删除这个元素（可撤销）',
                  onClick: () => {
                    setMenu(null)
                    removeElement()
                  },
                  style: {
                    ...menuItem(),
                    textAlign: 'center',
                    padding: '5px 0',
                    border: '1px solid rgba(232,135,58,0.55)',
                    color: '#e8873a',
                    gridColumn: 'span 1',
                  },
                },
                '删除元素',
              ),
            ),
            // The full editor: text, image width and every style field.
            renderProps(),
            h(
              'div',
              { style: { marginTop: '6px', paddingTop: '6px', borderTop: '1px solid rgba(0,0,0,0.08)' } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => {
                    setMenu(null)
                    insertTextBlock()
                  },
                  style: menuItem(),
                },
                '在此后插入一行文字',
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => {
                    setMenu(null)
                    insertPlaceholder()
                  },
                  style: menuItem(),
                },
                '在此后插入图片占位框',
              ),
            ),
          )
        : null

      // While the menu is open it is the only thing that responds.
      //
      // The overlay is a full-viewport transparent layer: every press lands on
      // it instead of the editor underneath, so a click meant to dismiss the
      // menu can never also select or edit something behind it. Intercepting
      // after the fact (closing on mousedown) was not enough — the same click
      // still reached the editor.
      const contextMenu = menu
        ? h(
            'div',
            {
              style: {
                position: 'fixed',
                inset: 0,
                zIndex: 9998,
                background: 'transparent',
              },
              onMouseDown: (e) => {
                // Only a press on the overlay itself closes; presses inside the
                // menu bubble here too, so check the target.
                if (e.target === e.currentTarget) setMenu(null)
              },
              onContextMenu: (e) => {
                e.preventDefault()
                if (e.target === e.currentTarget) setMenu(null)
              },
              onWheel: (e) => {
                // The page behind must not scroll while the menu is open.
                e.preventDefault()
              },
            },
            menuPanel,
          )
        : null


      // A tab row under the toolbar switches the main area between the editor
      // and the copyable source, so both share the full width.
      const tabRow = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '2px',
            padding: '0 10px',
            borderBottom: '1px solid rgba(128,128,128,0.24)',
            flex: '0 0 auto',
            fontSize: '11px',
          },
        },
        ...[
          ['preview', '预览'],
          ['code', '代码'],
        ].map(([id, label]) =>
          h(
            'button',
            {
              key: id,
              type: 'button',
              // Just switch. Syncing here (setDoc inside the same click) caused
              // the two state updates to race, leaving the old view on screen;
              // every edit already writes into `doc` via commit.
              onClick: () => setViewTab(id),
              style: {
                padding: '6px 12px',
                border: 'none',
                borderBottom: viewTab === id ? '2px solid #247bbf' : '2px solid transparent',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: '11px',
                fontWeight: viewTab === id ? 600 : 400,
                opacity: viewTab === id ? 1 : 0.6,
              },
            },
            label,
          ),
        ),
      )

      // Both views stay mounted; only their `display` flips. Conditional
      // rendering unmounted the editor, and a state update racing the click then
      // left the previous view on screen. Keeping both mounted removes that
      // failure mode, and the editor keeps its DOM so edits are never lost.


      /**
       * Coloured runs for the code layer, with the highlighted range wrapped.
       *
       * Highlighting happens here rather than in CSS so the mark lands on the
       * exact characters of the element, not on a whole line: an element nested
       * inside another shares its line with its parent.
       */
      const renderCodeWithHighlight = (text, hit) => {
        const runs = tokenizeHtml(text)
        if (!hit) {
          return runs.map((run, i) => h('span', { key: i, style: CODE_COLORS[run.kind] || null }, run.text))
        }
        const out = []
        let offset = 0
        runs.forEach((run, i) => {
          const runStart = offset
          const runEnd = offset + run.text.length
          offset = runEnd
          const baseStyle = CODE_COLORS[run.kind] || null
          // Outside the highlighted range: plain run.
          if (runEnd <= hit.start || runStart >= hit.end) {
            out.push(h('span', { key: i, style: baseStyle }, run.text))
            return
          }
          // Overlapping: split into before / inside / after.
          const insideFrom = Math.max(hit.start, runStart) - runStart
          const insideTo = Math.min(hit.end, runEnd) - runStart
          if (insideFrom > 0) {
            out.push(h('span', { key: 'b' + i, style: baseStyle }, run.text.slice(0, insideFrom)))
          }
          out.push(
            h(
              'span',
              { key: 'h' + i, 'data-code-hit': '1', style: { ...(baseStyle || {}), ...CODE_HIT_STYLE } },
              run.text.slice(insideFrom, insideTo),
            ),
          )
          if (insideTo < run.text.length) {
            out.push(h('span', { key: 'a' + i, style: baseStyle }, run.text.slice(insideTo)))
          }
        })
        return out
      }

      const codeView = h(
        'div',
        {
          style: {
            // Pinned to the bottom edge, growing upward with codeShare.
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: 'min(' + Math.max(0, codeShare) + '%, 100% - 20px)',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: '#22262d',
            color: '#d2d7de',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 10px',
              borderBottom: '1px solid rgba(128,128,128,0.15)',
              flex: '0 0 auto',
              fontSize: '10px',
            },
          },
          h(
            'span',
            {
              style: {
                background: '#247bbf',
                color: '#fff',
                padding: '2px 6px',
                borderRadius: '3px',
                fontSize: '10px',
                fontWeight: 600,
              },
            },
            'CODE',
          ),
          h(
            'button',
            {
              type: 'button',
              style: { ...BTN, padding: '2px 8px' },
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(doc)
                  setCopiedCode(true)
                  setTimeout(() => setCopiedCode(false), 1500)
                } catch (err) {
                  setHitInfo('复制失败：' + String(err?.message ?? err))
                }
              },
            },
            copiedCode ? '已复制' : '复制全部',
          ),
          h(
            'button',
            {
              type: 'button',
              style: { ...BTN, padding: '2px 8px' },
              title: '把剪贴板里的 HTML 读进来，替换当前文档',
              onClick: async () => {
                try {
                  // `readText` needs focus and a permission prompt in some
                  // browsers, so a failure here is reported rather than
                  // swallowed — otherwise the button looks dead.
                  const text = await navigator.clipboard.readText()
                  if (!text || !text.trim()) {
                    setHitInfo('剪贴板是空的')
                    return
                  }
                  if (!/<[a-z][\s\S]*>/i.test(text)) {
                    setHitInfo('剪贴板里没有 HTML 标签，可能复制的是纯文本')
                    return
                  }
                  commit(text)
                  setCodeDraft(null)
                  setHitInfo(`已从剪贴板导入 ${(text.length / 1024).toFixed(1)} KB`)
                } catch (err) {
                  setHitInfo('读取剪贴板失败：' + String(err?.message ?? err))
                }
              },
            },
            '粘贴 HTML',
          ),
          // The code panel edits a draft, so it needs an explicit way back from
          // that draft: apply it to the document (which also makes it undoable),
          // or throw it away. Both stay visible so their whereabouts is stable;
          // with no pending change they are simply greyed out.
          h(
            'span',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                marginLeft: '4px',
                paddingLeft: '6px',
                borderLeft: '1px solid rgba(128,128,128,0.3)',
              },
            },
            h(
              'button',
              {
                type: 'button',
                disabled: !codeDirty,
                title: '丢弃代码栏里的修改，还原为当前文档',
                onClick: () => {
                  setCodeDraft(null)
                  setHitInfo('已还原代码')
                },
                style: {
                  ...BTN,
                  padding: '2px 8px',
                  opacity: codeDirty ? 1 : 0.45,
                  cursor: codeDirty ? 'pointer' : 'default',
                },
              },
              '还原',
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: !codeDirty,
                title: '把代码栏里的修改应用到文档（可用撤销回退）',
                onClick: () => {
                  commit(codeText)
                  setCodeDraft(null)
                  setHitInfo('代码已应用到文档，可用撤销回退')
                },
                style: {
                  ...BTN,
                  padding: '2px 8px',
                  background: codeDirty ? '#247bbf' : 'transparent',
                  borderColor: codeDirty ? '#247bbf' : 'rgba(128,128,128,0.35)',
                  color: codeDirty ? '#fff' : 'inherit',
                  opacity: codeDirty ? 1 : 0.45,
                  cursor: codeDirty ? 'pointer' : 'default',
                },
              },
              '应用修改',
            ),
          ),
          h(
            'span',
            { style: { opacity: 0.55, fontSize: '10px' } },
            `${Math.round(doc.length / 1024)} KB · ${doc.length} 字符`,
          ),
        ),
        // Two layers: a coloured copy underneath, and the real textarea on top
        // with transparent text. Editing works exactly as before, while the
        // colouring comes from the rendered layer.
        h(
          'div',
          { style: { position: 'relative', flex: '1 1 auto', minHeight: 0, overflow: 'hidden' } },
          h('textarea', {
            ref: codeBoxRef,
            className: 'dsh-wechat-typeset-codeBox',
            value: codeText,
            spellCheck: false,
            // A paste is treated as a whole-document import: the clipboard in
            // the 135 editor only yields markup through copy, and pasting it
            // into a text mirror that never writes back would look like the
            // editor swallowed it. Typing still edits the draft as before.
            onPaste: (e) => {
              const pasted = e.clipboardData?.getData('text/plain') ?? ''
              // Anything with a tag in it is treated as a whole document. The
              // 135 editor can only hand its markup over through copy, so a
              // paste that lands in the draft without touching `doc` looks like
              // the editor swallowed it; pasting a fragment into existing code
              // still falls through to the ordinary draft behaviour.
              if (!/<[a-z][\s\S]*>/i.test(pasted)) return
              e.preventDefault()
              commit(pasted)
              setCodeDraft(null)
              setHitInfo(`已从剪贴板导入 ${(pasted.length / 1024).toFixed(1)} KB`)
            },
            onChange: (e) => {
              setCodeDraft(e.target.value)
              syncCodeScroll()
            },
            onScroll: syncCodeScroll,
            style: {
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              boxSizing: 'border-box',
              border: 'none',
              outline: 'none',
              resize: 'none',
              padding: '10px',
              margin: 0,
              fontFamily: 'Consolas,Menlo,monospace',
              fontSize: '11px',
              lineHeight: '1.55',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              background: 'transparent',
              color: 'transparent',
              caretColor: '#7fd1ff',
              overflow: 'auto',
              // Match the colour layer exactly: a scrollbar would narrow this
              // box and shift every wrap point away from the layer.
              scrollbarWidth: 'none',
              msOverflowStyle: 'none',
            },
          }),

          // The colour layer sits ON TOP of the textarea with pointer events
          // off: textarea paints its own background and would hide a layer
          // beneath it, so the coloured copy is drawn over the transparent text.
          h(
            'div',
            {
              ref: codeLayerRef,
              className: 'dsh-wechat-typeset-codeLayer',
              'aria-hidden': 'true',
              style: {
                position: 'absolute',
                inset: 0,
                // Scrollable so `scrollTop` can sync with the textarea, but with
                // no visible scrollbar: the textarea owns the real one.
                overflow: 'auto',
                scrollbarWidth: 'none',
                msOverflowStyle: 'none',
                padding: '10px',
                fontFamily: 'Consolas,Menlo,monospace',
                fontSize: '11px',
                lineHeight: '1.55',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                color: '#c8ced8',
                pointerEvents: 'none',
              },
            },
            ...renderCodeWithHighlight(codeText, codeHit),
          ),
        ),
      )

      // One dashed box, sized to the selection's margin box: it encloses the
      // element together with the spacing set on it. A second inner ring only
      // added noise at this size.
      // Drag handle + commit button, shown only in move mode.
      //
      // Two controls sit above the selection: a grip to drag, and 保存位置 to
      // accept the new position. Both are placed outside the box's top-left so
      // they never cover the content being moved.
      const dragHandle = moveMode && selRect
        ? h(
            'div',
            {
              style: {
                position: 'absolute',
                left: `${selRect.left - 10}px`,
                top: `${selRect.top - 28}px`,
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                zIndex: 6,
              },
            },
            h(
              'div',
              {
                title: '按住拖动，把它移到别处',
                onMouseDown: (e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  dropRef.current = null
                  setDrag({ active: true, drop: null })
                },
                style: {
                  width: '22px',
                  height: '22px',
                  borderRadius: '4px',
                  background: '#2e9e5b',
                  border: '1px solid #ffffff',
                  boxShadow: '0 1px 5px rgba(0,0,0,0.4)',
                  cursor: 'grab',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#fff',
                  fontSize: '11px',
                  lineHeight: 1,
                  userSelect: 'none',
                },
              },
              '⣿',
            ),
            h(
              'button',
              {
                type: 'button',
                title: '保存当前位置并退出移动模式',
                onClick: () => {
                  setMoveMode(false)
                  setHitInfo('位置已保存 · Ctrl+Z 可撤销')
                },
                style: {
                  height: '22px',
                  padding: '0 8px',
                  borderRadius: '4px',
                  border: '1px solid #2e9e5b',
                  background: '#2e9e5b',
                  color: '#fff',
                  cursor: 'pointer',
                  fontSize: '10px',
                  lineHeight: 1,
                  whiteSpace: 'nowrap',
                  boxShadow: '0 1px 5px rgba(0,0,0,0.4)',
                },
              },
              '保存位置',
            ),
          )
        : null

      // The insertion indicator: a blue rule where the element would land.
      const dropIndicator =
        drag?.active && drag.drop
          ? h('div', {
              style: {
                position: 'absolute',
                left: `${drag.drop.left}px`,
                top: `${drag.drop.top - 1}px`,
                width: `${drag.drop.width}px`,
                height: '3px',
                borderRadius: '2px',
                background: '#247bbf',
                boxShadow: '0 0 0 2px rgba(36,123,191,0.28)',
                pointerEvents: 'none',
                zIndex: 7,
              },
            })
          : null

      const selectionOverlay = selRect
        ? h(
            'div',
            {
              className: 'dsh-wechat-typeset-sel',
              style: {
                left: `${selRect.left}px`,
                top: `${selRect.top}px`,
                width: `${selRect.width}px`,
                height: `${selRect.height}px`,
                zIndex: 5,
              },
            },
          )
        : null

      const canvasView = h(
        'div',
        {
          ref: wrapRef,
          // Focusable so the arrow keys can reorder the selection: keyboard
          // handlers only fire while something inside the editor holds focus.
          tabIndex: -1,
          style: {
            // Absolutely placed from the top; the divider's 20px is taken out
            // of the height so it always has room.
            position: 'absolute',
            left: 0,
            right: 0,
            top: 0,
            height: 'calc(' + Math.max(0, 100 - codeShare) + '% - 20px)',
            overflow: 'auto',
            padding: '12px',
            background: '#f4f2ee',
            minWidth: 0,
            minHeight: 0,
            outline: 'none',
            position: 'relative',
            display: 'block',
          },
        },
        // A positioned stage holds both the document surface and the overlay.
        // The overlay cannot live inside `surfaceRef`: that node's innerHTML is
        // replaced on every render and would wipe it out.
        h(
          'div',
          {
            ref: stageRef,
            style: {
              maxWidth: canvasWidth + 'px',
              margin: '0 auto',
              position: 'relative',
            },
          },
          selectionOverlay,
          dragHandle,
          dropIndicator,
          // The live editor surface. It is wrapped in a scoped container so the
          // WeChat article CSS can be applied without leaking a blanket `*`
          // reset onto the rest of the panel (the preview pane uses an isolated
          // iframe for the same reason; the editor cannot, because it must stay
          // in the live document). SCOPED_WECHAT_CSS targets #studio-canvas,
          // and the msg-content class makes the ven doc rules apply verbatim.
          // All editor chrome (overlay, drag handle, drop indicator) lives above
          // this wrapper, so it is unaffected by the content styles.
          h(
            'div',
            { id: 'studio-canvas', className: 'msg-content' },
            h('style', null, SCOPED_WECHAT_CSS),
            h('div', { ref: surfaceRef }),
          ),
        ),
      )


      // The divider between the two panes: drag it to change the split.
      const paneDivider = h(
        'div',
        {
          onMouseDown: (e) => {
            e.preventDefault()
            const host = wrapRef.current ? wrapRef.current.parentElement : null
            const total = host ? host.clientHeight : window.innerHeight
            if (!total) return
            const startY = e.clientY
            const startShare = codeShare
            const onMove = (ev) => {
              // No button held means the release was missed somewhere: end the
              // drag instead of resizing on every later mouse move.
              if (ev.buttons === 0) {
                finish()
                return
              }
              // Moving up grows the code panel. The range runs the full span:
              // 0% collapses the panel to just this bar, 100% lets it cover the
              // editor entirely.
              const delta = ((startY - ev.clientY) / total) * 100
              const next = Math.min(100, Math.max(0, startShare + delta))
              setCodeShare(next)
            }
            // Releases everything the drag took hold of. Safe to call more than
            // once, because several different signals can end the same drag.
            let finished = false
            const finish = () => {
              if (finished) return
              finished = true
              window.removeEventListener('mousemove', onMove)
              window.removeEventListener('mouseup', finish)
              window.removeEventListener('pointerup', finish)
              window.removeEventListener('pointercancel', finish)
              window.removeEventListener('blur', finish)
              document.removeEventListener('mouseup', finish)
              document.body.style.cursor = ''
              document.body.style.userSelect = ''
            }

            // A drag that leaves the window never delivers mouseup to it, so the
            // gesture would stay "held" and keep resizing on the next mouse move.
            // Listening on several targets and signals covers the ways a release
            // can be missed: pointerup for modern engines, window blur when the
            // pointer is released outside the app, pointercancel for interruptions.
            document.body.style.cursor = 'ns-resize'
            document.body.style.userSelect = 'none'
            window.addEventListener('mousemove', onMove)
            window.addEventListener('mouseup', finish)
            window.addEventListener('pointerup', finish)
            window.addEventListener('pointercancel', finish)
            window.addEventListener('blur', finish)
            document.addEventListener('mouseup', finish)
          },
          title: '拖动调整预览与代码的高度',
          style: {
            // Pinned right above the code pane and never squeezed: this bar is
            // the only way back to it.
            position: 'absolute',
            left: 0,
            right: 0,
            // Clamped: at full height the bar parks just under the toolbar
            // instead of sliding off the top.
            bottom: 'min(' + Math.max(0, codeShare) + '%, 100% - 20px)',
            height: '20px',
            cursor: 'ns-resize',
            background: '#2a2f37',
            color: '#d2d7de',
            // Blue rules top and bottom mark the seam clearly against both the
            // pale editor above and the dark code pane below.
            borderTop: '2px solid #247bbf',
            borderBottom: '2px solid #247bbf',
            boxSizing: 'border-box',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 3,
          },
        },
        // Title on the left names the panel; the grip in the middle is the
        // affordance to drag.
        h(
          'span',
          {
            style: {
              position: 'absolute',
              left: '10px',
              fontSize: '10px',
              fontWeight: 600,
              letterSpacing: '.5px',
              color: '#c8ced8',
              pointerEvents: 'none',
              whiteSpace: 'nowrap',
            },
          },
          'HTML 代码',
        ),
        h('div', {
          style: {
            width: '32px',
            height: '2px',
            borderRadius: '1px',
            background: 'rgba(200,206,216,0.55)',
            pointerEvents: 'none',
          },
        }),
        // Always shown: the bar is also the only way to bring the panel back,
        // and a hint that appears only at exactly 0% is invisible while the
        // user is still dragging towards it.
        h(
          'span',
          {
            style: {
              position: 'absolute',
              right: '10px',
              fontSize: '9px',
              color: '#8b929c',
              pointerEvents: 'none',
              whiteSpace: 'nowrap',
            },
          },
          codeShare < 50 ? '↑ 上拉打开代码页' : '↓ 下拉收起代码页',
        ),
      )

      // One positioned container for the whole work area. Absolute placement of
      // the divider (bottom: 20px of the code pane) keeps it on screen no matter
      // how the panes are sized — inside a bare Fragment there was no containing
      // block, and the bar could end up outside the visible region.
      const mainArea = h(
        'div',
        {
          style: {
            flex: '1 1 auto',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            position: 'relative',
            overflow: 'hidden',
          },
        },
        canvasView,
        paneDivider,
        codeView,
      )

      return h(
        React.Fragment,
        null,
        importPanel,
        pushPanel,
        pushPrompt,
        h(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              height: '100%',
              minHeight: 0,
              position: 'relative',
            },
          },
          contextMenu,
          promptDialog,
          toolbar,
          statusBar,
          mainArea,
        ),
      )
    }

    /** The left-sidebar entry icon: the package's own mark, in theme colour. */
    const StudioSidebarIcon = ({ size = 18 }) =>
      h(
        'svg',
        { viewBox: '0 0 64 64', width: size, height: size, xmlns: 'http://www.w3.org/2000/svg' },
        h('rect', { x: 7, y: 7, width: 50, height: 50, rx: 10, fill: 'none', stroke: 'currentColor', strokeWidth: 2.6 }),
        h('path', { d: 'M18.4 16.2 L14.9 19.5 L18.4 22.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('line', { x1: 26.1, y1: 15, x2: 23.7, y2: 24, stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
        h('path', { d: 'M30.4 16.2 L33.9 19.5 L30.4 22.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('rect', { x: 14, y: 30.5, width: 36, height: 4.2, rx: 2.1, fill: 'currentColor', opacity: 0.9 }),
        h('rect', { x: 14, y: 38, width: 36, height: 4.2, rx: 2.1, fill: 'currentColor', opacity: 0.65 }),
        h('rect', { x: 14, y: 45.5, width: 24, height: 4.2, rx: 2.1, fill: 'currentColor', opacity: 0.4 }),
      )

    function apply(ctx) {
      ctx.effect(() =>
        ctx.sidebarRightTabs.register({
          id: PLUGIN_ID,
          kind: EDITOR_KIND,
          patterns: ['**/*.canvas', '**/*.article', '**/*.html'],
          priority: 'extension',
          title: () => '公众号排版',
          guide: [{ order: 20, title: () => '公众号排版', description: () => '可视化排版公众号文章，一键复制到微信编辑器' }],
        }),
      )
      ctx.effect(() =>
        ctx.slots.inject('sidebar.right.pane.tab', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab', key: PLUGIN_ID }, () => h(StudioErrorBoundary, null, h(StudioBody))),
        ),
      )
      ctx.effect(() =>
        ctx.slots.inject('sidebar.right.pane.tab.title', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: PLUGIN_ID }, () => h(StudioErrorBoundary, null, h(StudioTitle))),
        ),
      )
      // Left-sidebar entry: clicking it opens the editor in the main area, the
      // same shape Easy Paint uses. The right pane was tried first
      // (`selectPanel(null)` + `sidebarRight.openTab` + `openRightbar`), but it
      // only exists while the conversation is shown and an empty pane closes
      // itself again, so the entry kept flashing without opening anything. The
      // main-area panel is unconditional.
      ctx.effect(() =>
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: EDITOR_KIND,
              order: 30,
              label: () => '公众号排版',
            },
            StudioSidebarIcon,
          ),
        ),
      )
      ctx.effect(() =>
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: EDITOR_KIND },
            () => h(StudioErrorBoundary, null, h(StudioBody)),
          ),
        ),
      )
    }

    return {
      name: 'dsh-wechat-typeset',
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply,
    }
  },
})
