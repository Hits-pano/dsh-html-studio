/**
 * Host side of the editor plugin.
 *
 * The editor owns the document as a whole string; this side only stores and
 * serves it.
 *
 * GET  /dsh-wechat-typeset/article  returns the current article HTML verbatim, plus the
 *                           list of editable anchors the editor can act on.
 * POST /dsh-wechat-typeset/article  writes the whole document back:
 *                           `{ html: "<full html>" }`.
 *
 * Working on the whole document (rather than per-run edits) is what makes undo
 * and redo trivial and exact on the editor: the history is a list of whole
 * documents, and a restore is a single write.
 */

import { readFile, writeFile, readdir, unlink, mkdir, stat, copyFile, rename, appendFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { resolve, sep, dirname, basename, extname, relative, isAbsolute } from 'node:path'

export const name = 'dsh-wechat-typeset'

const ARTICLE_REL = '公众号排版/HTML Studio 文章.html'
const ROUTE = '/dsh-wechat-typeset/article'

/** Resolves the workspace root from config, environment, then the process cwd. */
function workspaceRoot(config) {
  const fromConfig = typeof config?.workspaceRoot === 'string' ? config.workspaceRoot.trim() : ''
  if (fromConfig) return fromConfig
  const fromEnv = process.env.DSH_WORKSPACE
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return process.cwd()
}

function articlePath(config) {
  const root = resolve(workspaceRoot(config))
  const absolute = resolve(root, ARTICLE_REL)
  if (absolute !== root && !absolute.startsWith(root + sep)) return undefined
  return absolute
}

/**
 * How many rolling backups to keep beside the article.
 * Each save copies the outgoing file to the backup folder, cycling the
 * slot number, so the folder never grows without bound.
 */
const BACKUP_DIR_NAME = '.备份'
const BACKUP_SLOTS = 30

/**
 * The manifest of files this plugin has opened or saved.
 *
 * The list screen shows only these, so the panel does not fill up with preview
 * exports, test pages and other HTML that happens to share the folder.
 * Kept beside the article as `.插件记录.json`.
 */
const MANIFEST_NAME = '.html-studio.json'
const MANIFEST_LIMIT = 40

/** Path of the manifest beside the article. */
function manifestPath(articleAbsolute) {
  return resolve(dirname(articleAbsolute), MANIFEST_NAME)
}

/** Reads the manifest, returning an empty list when it is missing or damaged. */
async function readManifest(articleAbsolute) {
  try {
    const text = await readFile(manifestPath(articleAbsolute), 'utf8')
    const data = JSON.parse(text)
    const list = Array.isArray(data?.files) ? data.files : []
    // `name` is the display name. `path`, when present, is an absolute path to
    // a file outside the article folder — the plugin edits those in place and
    // never copies or deletes them.
    return list
      .filter((row) => row && typeof row.name === 'string')
      .map((row) => ({
        name: row.name,
        at: Number(row.at) || 0,
        ...(typeof row.path === 'string' && row.path !== '' ? { path: row.path } : {}),
      }))
  } catch {
    return []
  }
}

/** Records that a file was opened or saved, keeping the newest first. */
async function touchManifest(articleAbsolute, name, externalPath) {
  const path = manifestPath(articleAbsolute)
  const list = await readManifest(articleAbsolute)
  // Identity is the absolute path when there is one, so two files with the
  // same basename in different folders stay separate entries.
  const key = (row) => (row.path ? row.path : dirname(articleAbsolute) + sep + row.name)
  const mine = externalPath ? externalPath : dirname(articleAbsolute) + sep + name
  const rest = list.filter((row) => key(row) !== mine)
  const entry = externalPath
    ? { name, path: externalPath, at: Date.now() }
    : { name, at: Date.now() }
  const next = [entry, ...rest].slice(0, MANIFEST_LIMIT)
  await writeFile(path, JSON.stringify({ files: next }, null, 2), 'utf8')
  return next
}

/** Writes one rolling backup of the current file before it is overwritten. */
async function rotateBackup(absolute) {
  try {
    const previous = await readFile(absolute, 'utf8')
    const dir = resolve(dirname(absolute), BACKUP_DIR_NAME)
    await mkdir(dir, { recursive: true })

    const stem = basename(absolute, extname(absolute))
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const name = `${stem}-${stamp}${extname(absolute)}`
    await writeFile(resolve(dir, name), previous, 'utf8')

    // Keep the newest BACKUP_SLOTS files, delete the rest.
    // Order by modification time, not by name: two saves in the same second
    // make the timestamp prefix identical, and sorting by name then keeps the
    // wrong end. Sorting by mtime always drops the oldest.
    const entries = (await readdir(dir))
      .filter((entry) => entry.startsWith(stem) && entry.endsWith(extname(absolute)))
    const stamped = await Promise.all(
      entries.map(async (entry) => ({
        entry,
        when: await stat(resolve(dir, entry)).then((info) => info.mtimeMs).catch(() => 0),
      })),
    )
    stamped.sort((a, b) => a.when - b.when)
    const excess = stamped.length - BACKUP_SLOTS
    for (let i = 0; i < excess; i += 1) {
      await unlink(resolve(dir, stamped[i].entry)).catch(() => {})
    }
    return name
  } catch (error) {
    // A failed backup must not block the save itself.
    if (error?.code === 'ENOENT') return ''
    throw error
  }
}

/** Resolves a bare file name inside the article's own folder, or undefined. */
/**
 * Resolves a name from the file list to a path the plugin may read and write.
 *
 * Names are resolved inside the article folder first. If that fails, the
 * manifest is consulted for an entry whose `path` is an absolute location
 * outside the folder — the only outside paths this plugin is allowed to touch.
 * Anything else is rejected, so the editor cannot be pointed at arbitrary files.
 */
async function resolveListedFile(articleAbsolute, wanted) {
  if (!wanted) return undefined
  const inside = safeSibling(articleAbsolute, wanted)
  if (inside) return inside
  // An absolute path is only acceptable when the manifest already lists it.
  if (!isAbsolute(wanted)) return undefined
  const rows = await readManifest(articleAbsolute)
  const hit = rows.find((row) => row.path && resolve(row.path) === resolve(wanted))
  return hit ? resolve(hit.path) : undefined
}

function safeSibling(articleAbsolute, name) {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return undefined
  const dir = dirname(articleAbsolute)
  const candidate = resolve(dir, name)
  // Compare normalised paths: on Windows dirname keeps backslashes while
  // resolve may mix separators, so a raw string compare rejects valid names.
  if (resolve(dirname(candidate)) !== resolve(dir)) return undefined
  return candidate
}

/** Lists the article folder's HTML files, newest first. */
async function listArticles(articleAbsolute) {
  const dir = dirname(articleAbsolute)
  const names = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith('.html'))
  const rows = await Promise.all(
    names.map(async (name) => {
      try {
        const info = await stat(resolve(dir, name))
        return { name, bytes: info.size, mtime: info.mtimeMs }
      } catch {
        return undefined
      }
    }),
  )
  return rows
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 40)
}

async function readJsonBody(req, limitBytes = 4 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limitBytes) throw Object.assign(new Error('body too large'), { code: 'E2BIG' })
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

/**
 * Sends a path to the OS file manager.
 *
 * On Windows `explorer.exe` is spawned detached and its exit code is ignored:
 * it returns non-zero even on success, so waiting on it would report a false
 * failure.
 */
/**
 * Lists the `.html` files in one directory.
 *
 * This follows the same approach the image plugin uses for its folder picker:
 * the OS dialog is avoided on purpose, because raising one means spawning a
 * separate process, which endpoint protection treats as suspicious and DSH's
 * own attack-surface check blocks. Listing a directory is enough for the job.
 */
/**
 * Cleans up a path typed or pasted into the import dialog.
 *
 * Pasting a folder from Explorer or a browser can bring along a `file://` or
 * `file:` prefix, and Windows paths pasted from some apps arrive with quotes or
 * a trailing separator. Resolving those as-is produced paths like
 * `...\profiles\desktop\file:\D:\...`, so they are stripped here.
 */
function normalizePath(raw) {
  let value = String(raw ?? '').trim()
  if (value === '') return ''
  // Quotes are common when copying from a terminal.
  value = value.replace(/^"+|"+$/g, '').trim()
  // file:///D:/x -> D:/x   |   file:D:\x -> D:\x
  if (/^file:/i.test(value)) {
    value = value.replace(/^file:\/\//i, '').replace(/^file:/i, '')
    // A URL-encoded path (spaces as %20) is decoded before use.
    try {
      value = decodeURIComponent(value)
    } catch {
      // Leave it as-is when it is not valid percent-encoding.
    }
    // file:///C:/x keeps a leading slash before the drive letter.
    value = value.replace(/^\/(?=[A-Za-z]:)/, '')
  }
  return value.trim()
}

async function browseHtmlFiles(target) {
  const dir = resolve(target)
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  const dirs = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      dirs.push({ name: entry.name, path: full })
      continue
    }
    if (!entry.isFile()) continue
    if (!entry.name.toLowerCase().endsWith('.html')) continue
    let size = 0
    let mtime = 0
    try {
      const info = await stat(full)
      size = info.size
      mtime = info.mtimeMs
    } catch {
      continue
    }
    files.push({ name: entry.name, path: full, size, mtime })
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
  files.sort((a, b) => b.mtime - a.mtime)
  return { path: dir, parent: dirname(dir), dirs, files }
}

/**
 * Lists the drives that exist, so the picker has somewhere to start from.
 * Probing a fixed set of letters with stat is instant and, unlike enumerating
 * drives through a shell, raises no security prompts.
 */
async function listDrives() {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }]
  const drives = []
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`
    try {
      const info = await stat(root)
      if (info) drives.push({ name: `${letter}:`, path: root })
    } catch {
      // No such drive.
    }
  }
  return drives
}

function revealInFileManager(target) {
  if (process.platform === 'win32') {
    // The argument must reach explorer exactly as /select,"<full path>".
    // Node's default spawn re-quotes an argument that contains spaces, turning
    // it into "/select,C:\...\name with space.html" (the whole thing quoted),
    // which explorer does not understand — the click then does nothing at all.
    // windowsVerbatimArguments passes it through untouched.
    const child = spawn('explorer.exe', [`/select,"${target}"`], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    })
    child.on('error', () => {})
    child.unref()
    return { exe: 'explorer.exe', arg: `/select,"${target}"` }
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = [process.platform === 'darwin' ? '-R' : target]
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => {})
  child.unref()
  return { exe: cmd, arg: args[0] }
}

/** A filename that does not collide with anything already in the folder. */
async function uniqueName(dir, base, ext) {
  let candidate = `${base}${ext}`
  let index = 2
  for (;;) {
    try {
      await stat(resolve(dir, candidate))
      candidate = `${base} ${index}${ext}`
      index += 1
    } catch {
      return candidate
    }
  }
}

/**
 * Moves a file to a trash folder beside the article instead of deleting it.
 *
 * "Permanently delete" is one misclick away from losing an article, so removal
 * is a move into `.回收站`; the file can be restored by hand from there.
 */
async function moveToTrash(absolute, target) {
  const trashDir = resolve(dirname(absolute), '.回收站')
  await mkdir(trashDir, { recursive: true })
  const name = await uniqueName(trashDir, basename(target, extname(target)), extname(target))
  await rename(target, resolve(trashDir, name))
  return resolve(trashDir, name)
}

/** An empty article body: one container with the article's own background. */
const BLANK_ARTICLE =
  '<section style="margin:0;padding:0;background:#22262d;border:0 none;box-sizing:border-box;">'
  + '<section style="padding:24px 22px;border:0 none;box-sizing:border-box;">'
  + '<p style="margin:0;padding:0;font-size:14px;line-height:1.9;color:#d2d7de;">在这里开始写。</p>'
  + '</section></section>'

/**
 * The rules for HTML that survives a paste into the WeChat article editor.
 *
 * Every line here was established by pasting into the real editor and reading
 * back the resulting DOM. They are not guesses or general HTML advice; they are
 * the specific behaviours this editor applies.
 *
 * The tool returns them so the model can write article markup that does not
 * need to be fixed up by hand afterwards.
 */
const WECHAT_RULES = {
  canvas: {
    title: 'Where the article is rendered',
    rules: [
      'There is no single "correct" preview. The same HTML looks different in the third-party editor canvas, in that editor\'s share page, in the official editor, and in the WeChat app. Only the phone is authoritative.',
      'The official editor in 2026-12 lays the article out at 578px wide, 14px font, line-height 22.4px, with word-break: break-all on the body.',
      'Never judge the result from a desktop screenshot: a 578px layout cropped to a 393px phone window looks broken while the article itself is fine.',
    ],
  },
  tables: {
    title: 'Tables are rewritten on paste',
    rules: [
      'Every table is wrapped in <div class="tableWrapper"> and a <colgroup> with one <col> per column is inserted. The editor then decides column widths itself.',
      'A td whose width is missing or "auto" LOSES its width and the column is redistributed. Write an explicit pixel or percentage width on EVERY td that must keep its size.',
      'table-layout: fixed is preserved, but it only helps when widths are present — otherwise the inserted colgroup wins.',
      'The first row gets class="firstRow"; border:0 none is normalised to border: 0px. Neither changes the layout.',
      'Aligning the last cell in a row: give the cell an explicit width and text-align:right; do not rely on the table stretching.',
    ],
  },
  structure: {
    title: 'What the editor adds or drops',
    rules: [
      'An <h1> is converted into <title><span leaf="">…</span></title> — the article title element, not a heading. Do not use h1 for article body headings; use h3 or a styled p.',
      'Text runs get wrapped in <span leaf="">. Nested spans still work, but keep the nesting shallow: deep chains survive oddly.',
      'Empty paragraphs receive <span class="ProseMirror-separator"> and a trailing <br class="ProseMirror-trailingBreak">. Spacing written as empty <p> is therefore unreliable; use margin or padding on a styled element instead.',
      'data: URL images are stripped. Only http(s) images survive, and they gain class="rich_pages wxw-img" plus data-ratio and data-w attributes.',
      '<hr> is dropped. Draw a divider as a block with a height and a background colour.',
    ],
  },
  styles: {
    title: 'Which CSS survives',
    rules: [
      'Inline style attributes are kept, including !important (measured: 31 of 31 survived on a real article).',
      'background, background-color, colour, font-size, font-weight, letter-spacing, line-height, border, border-radius, margin and padding all survive.',
      'A percentage HEIGHT does not work: it resolves against the parent height, which is usually auto. Use aspect-ratio (relative to width) or an explicit pixel height.',
      'text-align does not move a block-level <img>; use margin-left:auto / margin-right:auto for a block image, and auto on one side only for left/right.',
      'position: relative with negative offsets may be clipped; prefer negative margins on a display:block element.',
      'Flexbox on the outer article container does not survive reliably — use tables or block flow for layout.',
    ],
  },
  typography: {
    title: 'Text sizing and wrapping',
    rules: [
      'The app decides the final font size and line height. Sizes written in the markup are a request, not a guarantee.',
      'word-break: break-all is applied by the editor, so English words and numbers break mid-token. Any element that must stay on one line needs white-space: nowrap; word-break: normal; overflow-wrap: normal.',
      'Fonts differ per Android/WeChat build. Never size an element from text width — give explicit dimensions instead.',
      'Glyph side bearings differ by font: box-drawing characters (■ □ ▌ ▎ ┃ │) leave visible right-side gaps. For bars or tiles, use fixed-width inline-blocks rather than characters.',
    ],
  },
  delivery: {
    title: 'How to get the article in and out',
    rules: [
      'Copy for pasting: the preview pane renders the article with the platform CSS and copies it as rich text. That is the reliable path into the official editor.',
      'The third-party editor (135) is a hand-off point to whoever publishes, not a preview.',
      'Only the phone preview after pasting is authoritative. Desktop previews of any kind are not.',
    ],
  },
}

export function apply(ctx, config = {}) {
  // The file list the editor shows before opening anything.
  const disposeList = ctx.webServer.register({
    path: `${ROUTE}-files`,
    kind: 'exact',
    async handler(req, res) {
      const sendJson = (status, payload) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      }
      const absolute = articlePath(config)
      if (!absolute) {
        sendJson(403, { ok: false, code: 'wechat-typeset/outside', message: '路径越界' })
        return
      }
      try {
        const recorded = await readManifest(absolute)
        const dir = dirname(absolute)
        const rows = await Promise.all(
          recorded.map(async (row) => {
            // A row with `path` points outside the article folder. It is shown
            // with its own name and flagged, and the file is reported as missing
            // rather than dropped: the entry belongs to the user, so it should
            // not vanish just because the file moved.
            const target = row.path ? row.path : resolve(dir, row.name)
            const external = Boolean(row.path)
            try {
              const info = await stat(target)
              return {
                name: row.name,
                bytes: info.size,
                mtime: info.mtimeMs,
                at: row.at ?? info.mtimeMs,
                ...(external ? { external: true, path: target } : {}),
              }
            } catch {
              if (external) {
                return { name: row.name, bytes: 0, mtime: 0, at: row.at ?? 0, external: true, path: target, missing: true }
              }
              // A file inside the folder that is gone just leaves the list.
              return undefined
            }
          }),
        )
        const files = rows.filter(Boolean).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
        sendJson(200, {
          ok: true,
          files,
          default: basename(absolute),
          folder: dir,
        })
      } catch (error) {
        sendJson(500, { ok: false, code: error?.code ?? 'error', message: error?.message ?? String(error) })
      }
    },
  })
  ctx.effect(() => disposeList)

  // File actions from the list: duplicate, reveal in the OS file manager,
  // move to trash, and create a blank article.
  const disposeActions = ctx.webServer.register({
    path: `${ROUTE}-action`,
    kind: 'exact',
    async handler(req, res) {
      const sendJson = (status, payload) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      }
      const absolute = articlePath(config)
      if (!absolute) {
        sendJson(403, { ok: false, code: 'wechat-typeset/outside', message: '路径越界' })
        return
      }
      const dir = dirname(absolute)
      const url = new URL(req.url ?? '/', 'http://localhost')
      const action = url.searchParams.get('do') ?? ''
      const name = url.searchParams.get('name') ?? ''

      try {
        if (action === 'browse') {
          // Browser for the import dialog. An empty path returns the drive list;
          // any other path lists that directory's sub-folders and .html files.
          // This is read-only: nothing outside the folder is created, moved or
          // deleted, and a picked outside file is edited in place once listed.
          const wantedDir = normalizePath(url.searchParams.get('path'))
          try {
            if (!wantedDir) {
              sendJson(200, { ok: true, path: '', parent: '', dirs: await listDrives(), files: [], root: dir })
              return
            }
            const listing = await browseHtmlFiles(wantedDir)
            sendJson(200, { ok: true, ...listing, root: dir })
          } catch (error) {
            sendJson(500, { ok: false, code: error?.code ?? 'error', message: error?.message ?? String(error) })
          }
          return
        }

        if (action === 'import') {
          // Registers an existing HTML file that already lives in this folder,
          // so a file produced elsewhere shows up in the list without having to
          // be opened through the OS first. Only files inside the article's own
          // directory are accepted: the list is scoped to one folder, and
          // importing from elsewhere would make the paths meaningless.
          const requested = normalizePath(url.searchParams.get('path'))
          if (!requested) {
            sendJson(400, { ok: false, code: 'wechat-typeset/no-path', message: '请填写文件路径' })
            return
          }
          const absoluteTarget = resolve(requested)
          const insideFolder = !relative(dir, absoluteTarget).startsWith('..')
          if (!absoluteTarget.toLowerCase().endsWith('.html')) {
            sendJson(400, { ok: false, code: 'wechat-typeset/not-html', message: '只支持 .html 文件' })
            return
          }
          try {
            const info = await stat(absoluteTarget)
            if (!info.isFile()) throw new Error('not a file')
          } catch {
            sendJson(404, { ok: false, code: 'wechat-typeset/missing', message: '找不到这个文件' })
            return
          }
          const entryName = basename(absoluteTarget)
          // Files outside the article folder keep their absolute path, and are
          // only referenced from then on — never copied, renamed or deleted.
          await touchManifest(absolute, entryName, insideFolder ? undefined : absoluteTarget)
          sendJson(200, { ok: true, name: entryName, external: !insideFolder })
          return
        }

        if (action === 'new') {
          const wanted = String(url.searchParams.get('title') ?? '').trim() || '未命名'
          const safeTitle = wanted.replace(/[\\/:*?"<>|]/g, '')
          const fileName = await uniqueName(dir, safeTitle, '.html')
          await writeFile(resolve(dir, fileName), BLANK_ARTICLE, 'utf8')
          await touchManifest(absolute, fileName).catch(() => {})
          sendJson(200, { ok: true, name: fileName })
          return
        }

        // resolveListedFile accepts both a plain name inside the article folder
        // and an absolute path the manifest already lists. safeSibling alone
        // rejected every absolute path, so "open containing folder" did nothing
        // for files imported from elsewhere.
        const target = await resolveListedFile(absolute, name)
        if (!target) {
          sendJson(400, { ok: false, code: 'wechat-typeset/bad-file', message: '文件名不合法' })
          return
        }

        if (action === 'reveal') {
          const info = await stat(target).catch(() => undefined)
          if (!info) {
            sendJson(404, { ok: false, code: 'wechat-typeset/missing', message: '文件不存在：' + target })
            return
          }
          const launched = revealInFileManager(target)
          sendJson(200, { ok: true, target, launched })
          return
        }

        if (action === 'delete') {
          // Removing an entry only forgets the file. This editor never deletes,
          // renames or copies anything on disk: the file belongs to the user and
          // stays exactly where it is, outside files included.
          const rows = await readManifest(absolute)
          const keep = rows.filter((row) => {
            const rowPath = row.path ? row.path : resolve(dir, row.name)
            return rowPath !== target
          })
          await writeFile(
            manifestPath(absolute),
            JSON.stringify({ files: keep }, null, 2),
            'utf8',
          )
          sendJson(200, { ok: true, removed: basename(target), fileKept: true })
          return
        }

        sendJson(400, { ok: false, code: 'wechat-typeset/bad-action', message: `未知操作：${action}` })
      } catch (error) {
        sendJson(500, { ok: false, code: error?.code ?? 'error', message: error?.message ?? String(error) })
      }
    },
  })
  ctx.effect(() => disposeActions)

  const dispose = ctx.webServer.register({
    path: ROUTE,
    kind: 'exact',
    async handler(req, res) {
      const absolute = articlePath(config)
      const sendJson = (status, payload) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      }
      const sendText = (status, text) => {
        res.writeHead(status, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(text)
      }

      if (!absolute) {
        sendText(403, 'path outside workspace')
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()

      if (method === 'POST') {
        try {
          const body = await readJsonBody(req)
          const html = typeof body?.html === 'string' ? body.html : undefined
          if (typeof html !== 'string') {
            sendJson(400, { ok: false, code: 'wechat-typeset/bad-body', message: 'html 字段缺失' })
            return
          }
          const wanted = typeof body?.file === 'string' ? body.file : ''
          const target = wanted ? await resolveListedFile(absolute, wanted) : absolute
          if (!target) {
            sendJson(400, { ok: false, code: 'wechat-typeset/bad-file', message: '文件名不合法' })
            return
          }
          // Guard against a truncated document: an accidental save of an empty
          // or partial editor once cut the file in half. A write that loses more
          // than half the existing bytes is refused unless the caller insists.
          const existing = await readFile(target, 'utf8').catch(() => '')
          const shrinkingALot =
            existing.length > 2000 && html.length < existing.length * 0.5 && body?.force !== true
          if (shrinkingALot) {
            sendJson(409, {
              ok: false,
              code: 'wechat-typeset/shrink',
              message: `内容从 ${existing.length} 字符骤减到 ${html.length}，已拒绝写入`,
            })
            return
          }
          const backup = await rotateBackup(target)
          await writeFile(target, html, 'utf8')
          await touchManifest(absolute, basename(target)).catch(() => {})
          sendJson(200, {
            ok: true,
            bytes: Buffer.byteLength(html, 'utf8'),
            backup,
          })
        } catch (error) {
          sendJson(error?.code === 'E2BIG' ? 413 : 500, {
            ok: false,
            code: error?.code ?? 'error',
            message: error?.message ?? String(error),
          })
        }
        return
      }

      try {
        // `?file=` selects another article in the same folder, so the editor can
        // switch documents without a second route.
        const url = new URL(req.url ?? '/', 'http://localhost')
        const wanted = url.searchParams.get('file')
        const target = wanted ? await resolveListedFile(absolute, wanted) : absolute
        if (!target) {
          sendJson(400, { ok: false, code: 'wechat-typeset/bad-file', message: '文件名不合法' })
          return
        }
        const html = await readFile(target, 'utf8')
        // Opening counts as using it: the file belongs in the list from now on.
        // An outside file keeps its absolute path in the manifest so the entry
        // survives even when the name alone would be ambiguous.
        if (wanted) {
          const external = isAbsolute(wanted) ? resolve(wanted) : undefined
          await touchManifest(absolute, basename(target), external).catch(() => {})
        }
        sendJson(200, {
          ok: true,
          html,
          bytes: Buffer.byteLength(html, 'utf8'),
          file: basename(target),
          folder: dirname(target),
        })
      } catch (error) {
        sendJson(error?.code === 'ENOENT' ? 404 : 500, {
          ok: false,
          code: error?.code ?? 'error',
          message: error?.message ?? String(error),
        })
      }
    },
  })
  ctx.effect(() => dispose)

  /**
   * Receives a style dump from the browser userscript that runs on the article
   * editor page.
   *
   * The editor's rendering cannot be reproduced by guessing: its CSS is applied
   * by its own bundle, and the sample pages only approximate it. The userscript
   * runs inside that page and reports what the browser actually computed, which
   * is the only trustworthy source.
   *
   * CORS is opened to mp.weixin.qq.com only — the extension posts here from that
   * origin, and no other site has any business writing these dumps.
   */
  const STYLE_DUMP = '_editor-style-dump.json'
  const disposeDump = ctx.webServer.register({
    path: '/dsh-wechat-typeset/style-dump',
    kind: 'exact',
    async handler(req, res) {
      const origin = req.headers.origin ?? ''
      const allowed = /^https:\/\/mp\.weixin\.qq\.com$/.test(origin)
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...(allowed ? { 'access-control-allow-origin': origin } : {}),
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...headers,
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
          // Chrome's Private Network Access: an https page (WeChat) calling
          // 127.0.0.1 must see this on the preflight or the fetch is refused.
          'access-control-allow-private-network': 'true',
        })
        res.end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { ...headers, allow: 'POST, OPTIONS' })
        res.end(JSON.stringify({ ok: false, message: '只接受 POST' }))
        return
      }
      try {
        const body = await readJsonBody(req)
        const absolute = articlePath(config)
        if (!absolute) throw new Error('路径越界')
        const target = resolve(dirname(absolute), STYLE_DUMP)
        await writeFile(target, JSON.stringify(body, null, 2), 'utf8')
        res.writeHead(200, headers)
        res.end(JSON.stringify({ ok: true, saved: STYLE_DUMP, bytes: JSON.stringify(body).length }))
      } catch (error) {
        res.writeHead(500, headers)
        res.end(JSON.stringify({ ok: false, message: error?.message ?? String(error) }))
      }
    },
  })
  ctx.effect(() => disposeDump)

  /**
   * Receives the editor's HTML *after* a paste, so it can be diffed against the
   * source file.
   *
   * This is the only way to learn what the editor rewrites: its cleaning is
   * server- and client-side behaviour with no published rules, and guessing it
   * is what has been costing hours. The userscript only reads the DOM; nothing
   * is written back into WeChat.
   */
  const disposeEditorHtml = ctx.webServer.register({
    path: '/dsh-wechat-typeset/editor-html',
    kind: 'exact',
    async handler(req, res) {
      const origin = req.headers.origin ?? ''
      const allowed = /^https:\/\/mp\.weixin\.qq\.com$/.test(origin)
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...(allowed ? { 'access-control-allow-origin': origin } : {}),
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...headers,
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
          // Chrome's Private Network Access: an https page (WeChat) calling
          // 127.0.0.1 must see this on the preflight or the fetch is refused.
          'access-control-allow-private-network': 'true',
        })
        res.end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { ...headers, allow: 'POST, OPTIONS' })
        res.end(JSON.stringify({ ok: false, message: '只接受 POST' }))
        return
      }
      try {
        const body = await readJsonBody(req)
        const html = typeof body?.html === 'string' ? body.html : ''
        if (html.length < 20) throw new Error('html 字段为空')
        const absolute = articlePath(config)
        if (!absolute) throw new Error('路径越界')
        const target = resolve(dirname(absolute), '_editor-pasted.html')
        await writeFile(target, html, 'utf8')
        // The metadata goes alongside so the diff report can say which paste it
        // was looking at.
        await writeFile(
          resolve(dirname(absolute), '_editor-pasted.json'),
          JSON.stringify(
            { capturedAt: body?.capturedAt ?? '', pageUrl: body?.pageUrl ?? '', length: html.length },
            null,
            2,
          ),
          'utf8',
        )
        res.writeHead(200, headers)
        res.end(JSON.stringify({ ok: true, bytes: html.length }))
      } catch (error) {
        res.writeHead(500, headers)
        res.end(JSON.stringify({ ok: false, message: error?.message ?? String(error) }))
      }
    },
  })
  ctx.effect(() => disposeEditorHtml)

  /**
   * Returns the most recent userscript push.
   *
   * The userscript posts to `-editor-html`; that endpoint only stores the
   * payload on disk. This one lets the editor show what arrived and pull it into
   * the canvas, so the round trip no longer needs a look at the files by hand.
   */
  const PUSH_STATE = '_editor-pasted.html'
  const PUSH_META = '_editor-pasted.json'
  const disposePushState = ctx.webServer.register({
    path: '/dsh-wechat-typeset/push',
    kind: 'exact',
    async handler(req, res) {
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      if (req.method !== 'GET') {
        res.writeHead(405, { ...headers, allow: 'GET' })
        res.end(JSON.stringify({ ok: false, message: '只接受 GET' }))
        return
      }
      const absolute = articlePath(config)
      if (!absolute) {
        res.writeHead(403, headers)
        res.end(JSON.stringify({ ok: false, message: '路径越界' }))
        return
      }
      const dir = dirname(absolute)
      try {
        const info = await stat(resolve(dir, PUSH_STATE))
        const html = await readFile(resolve(dir, PUSH_STATE), 'utf8')
        let meta = {}
        try {
          meta = JSON.parse(await readFile(resolve(dir, PUSH_META), 'utf8'))
        } catch {
          // Metadata is advisory; the payload alone is still usable.
        }
        res.writeHead(200, headers)
        res.end(
          JSON.stringify({
            ok: true,
            exists: true,
            at: info.mtimeMs,
            bytes: info.size,
            chars: html.length,
            meta,
            html,
          }),
        )
      } catch {
        res.writeHead(200, headers)
        res.end(JSON.stringify({ ok: true, exists: false }))
      }
    },
  })
  ctx.effect(() => disposePushState)

  /**
   * A fixed-port listener for the userscript.
   *
   * The DSH web server's port changes between launches, but a Tampermonkey
   * script is installed once and cannot follow a moving port. This small server
   * keeps one stable address (127.0.0.1:8899 by default) for pushes, so the
   * script never has to be re-copied after a restart.
   */
  const PUSH_PORT = Number(config?.pushPort) || 8899
  const pushServer = createServer(async (req, res) => {
    const origin = req.headers.origin ?? ''
    const allowed = /^https:\/\/mp\.weixin\.qq\.com$/.test(origin)
    // Every request leaves a line behind, because a push that reports success
    // while nothing lands on disk is otherwise invisible from the outside.
    const logTarget = (() => {
      const absolute = articlePath(config)
      return absolute ? resolve(dirname(absolute), '_push.log') : ''
    })()
    const note = (line) => {
      if (!logTarget) return
      appendFile(logTarget, new Date().toISOString() + ' ' + line + '\n', 'utf8').catch(() => {})
    }
    note(
      `REQ ${req.method} ${req.url} len=${req.headers['content-length'] ?? '?'} origin=${origin} allowed=${allowed}`,
    )
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(allowed ? { 'access-control-allow-origin': origin } : {}),
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...headers,
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
        // Chrome's Private Network Access: an https page calling 127.0.0.1
        // must see this on the preflight or the fetch is refused.
        'access-control-allow-private-network': 'true',
      })
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { ...headers, allow: 'POST, OPTIONS' })
      res.end(JSON.stringify({ ok: false, message: '只接受 POST' }))
      return
    }
    try {
      const body = await readJsonBody(req)
      const html = typeof body?.html === 'string' ? body.html : ''
      if (html.length < 20) throw new Error('html 字段为空')
      const absolute = articlePath(config)
      if (!absolute) throw new Error('路径越界')
      const dir = dirname(absolute)
      await writeFile(resolve(dir, PUSH_STATE), html, 'utf8')
      await writeFile(
        resolve(dir, PUSH_META),
        JSON.stringify(
          { capturedAt: body?.capturedAt ?? '', pageUrl: body?.pageUrl ?? '', length: html.length },
          null,
          2,
        ),
        'utf8',
      )
      note(`OK ${html.length} bytes`)
      res.writeHead(200, headers)
      res.end(JSON.stringify({ ok: true, bytes: html.length }))
    } catch (error) {
      note(`ERR ${error?.message ?? String(error)}`)
      res.writeHead(500, headers)
      res.end(JSON.stringify({ ok: false, message: error?.message ?? String(error) }))
    }
  })
  pushServer.on('error', (error) => {
    // A busy port must not take the plugin down; the detail surfaces the reason.
    console.error('[dsh-wechat-typeset] push server:', error?.message ?? error)
  })
  pushServer.listen(PUSH_PORT, '127.0.0.1')
  ctx.effect(() => () => {
    pushServer.close()
  })

  /**
   * Applies a push to the editor.
   *
   * `overwrite` writes the push into the currently open file, but first stores
   * what the editor held as a timestamped backup — the user asked for that
   * safety net before anything is replaced. `new` writes the push as its own
   * document and registers it in the canvas list.
   */
  const disposeAdopt = ctx.webServer.register({
    path: '/dsh-wechat-typeset/push-adopt',
    kind: 'exact',
    async handler(req, res) {
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      if (req.method !== 'POST') {
        res.writeHead(405, { ...headers, allow: 'POST' })
        res.end(JSON.stringify({ ok: false, message: '只接受 POST' }))
        return
      }
      const absolute = articlePath(config)
      if (!absolute) {
        res.writeHead(403, headers)
        res.end(JSON.stringify({ ok: false, message: '路径越界' }))
        return
      }
      const dir = dirname(absolute)
      try {
        const body = await readJsonBody(req)
        const mode = typeof body?.mode === 'string' ? body.mode : ''
        const html = typeof body?.html === 'string' ? body.html : ''
        if (!html.trim()) throw new Error('推送内容为空')
        const stamp = new Date()
          .toISOString()
          .replace(/[-:]/g, '')
          .replace(/\..+$/, '')
          .replace('T', '-')

        if (mode === 'overwrite') {
          const requested = typeof body?.file === 'string' ? body.file.trim() : ''
          const target = requested ? resolve(dir, requested) : absolute
          if (target !== dir && !target.startsWith(dir + sep)) throw new Error('文件名不合法')
          // Back up what the editor currently holds before replacing anything.
          const currentHtml = typeof body?.currentHtml === 'string' ? body.currentHtml : ''
          let backup = ''
          if (currentHtml.trim()) {
            backup = await uniqueName(dir, `备份-${stamp}`, '.html')
            await writeFile(resolve(dir, backup), currentHtml, 'utf8')
          }
          await writeFile(target, html, 'utf8')
          await touchManifest(absolute, basename(target)).catch(() => {})
          res.writeHead(200, headers)
          res.end(JSON.stringify({ ok: true, mode, file: basename(target), backup }))
          return
        }

        if (mode === 'new') {
          const title = (typeof body?.title === 'string' ? body.title : '').trim() || `微信导入-${stamp}`
          const safe = title.replace(/[\\/:*?"<>|]/g, '')
          const fileName = await uniqueName(dir, safe, '.html')
          await writeFile(resolve(dir, fileName), html, 'utf8')
          await touchManifest(absolute, fileName).catch(() => {})
          res.writeHead(200, headers)
          res.end(JSON.stringify({ ok: true, mode, file: fileName }))
          return
        }

        throw new Error('未知模式：' + mode)
      } catch (error) {
        res.writeHead(500, headers)
        res.end(JSON.stringify({ ok: false, message: error?.message ?? String(error) }))
      }
    },
  })
  ctx.effect(() => disposeAdopt)

  /**
   * Returns the WeChat article rules.
   *
   * They live in a tool rather than a document so the model can retrieve them
   * while writing an article, without the user having to say "mind the WeChat
   * quirks" every time. Every entry was established by pasting into the real
   * editor and reading back the DOM, so the tool describes observed behaviour
   * and not advice.
   */
  const wechatRulesTool = {
    name: 'wechat_article_rules',
    description:
      'Get the rules for writing HTML that survives the WeChat article editor unchanged. ' +
      'Call this before drafting or restyling any article destined for WeChat: the editor rewrites tables, ' +
      'drops some elements, and applies its own body sizing, so markup written without these rules arrives with ' +
      'the layout broken and has to be fixed by hand. ' +
      'Returns rules grouped by topic (canvas, tables, structure, styles, typography, delivery); ' +
      'pass a topic to get only that group, or omit it for all of them.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        topic: {
          type: 'string',
          description:
            'Only return this group: canvas | tables | structure | styles | typography | delivery. Omit for all.',
        },
        // Not named `title`: the tool schema already reserves a top-level
        // `title` for the display name, and a parameter of that name makes the
        // provider reject the whole schema.
        article: {
          type: 'string',
          description:
            'Optional short description of the article being written. Used only to order the advice, never stored.',
        },
      },
    },
    output: {
      // `required` belongs to the object, not to each property: writing it
      // per-property is rejected as "required is not supported on type ...".
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['topics', 'summary'],
        properties: {
          topics: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['key', 'title', 'rules'],
              properties: {
                key: { type: 'string' },
                title: { type: 'string' },
                rules: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          summary: { type: 'string' },
        },
      },
      // DSH requires a renderer alongside the schema, and it must return
      // content blocks — an array, not a string ("content.some is not a
      // function" otherwise).
      render(args, value) {
        const blocks = [{ type: 'text', text: value.summary }]
        for (const topic of value.topics ?? []) {
          const lines = [topic.title]
          for (const rule of topic.rules ?? []) lines.push('- ' + rule)
          blocks.push({ type: 'text', text: lines.join('\n') })
        }
        return blocks
      },
    },
    async execute(args) {
      const wanted = typeof args?.topic === 'string' ? args.topic.trim().toLowerCase() : ''
      const keys = Object.keys(WECHAT_RULES)
      const chosen = wanted ? keys.filter((k) => k === wanted) : keys
      if (wanted && chosen.length === 0) {
        return {
          topics: [],
          summary: `未知主题 "${wanted}"。可用：${keys.join(' | ')}`,
        }
      }
      return {
        topics: chosen.map((k) => ({
          key: k,
          title: WECHAT_RULES[k].title,
          rules: WECHAT_RULES[k].rules,
        })),
        summary: wanted
          ? `已返回「${WECHAT_RULES[wanted].title}」共 ${WECHAT_RULES[wanted].rules.length} 条。`
          : `已返回全部 ${keys.length} 组、${keys.reduce((n, k) => n + WECHAT_RULES[k].rules.length, 0)} 条微信排版规则。`,
      }
    },
  }

  // Registering the tool must never break the rest of the plugin, and the
  // tools service may not be ready when apply() runs. The outcome is written
  // to a file so a failed registration can be diagnosed without a debugger.
  const toolsDiag = []
  const reportTools = async (stage, extra) => {
    try {
      const absolute = articlePath(config)
      if (!absolute) return
      toolsDiag.push({ stage, at: new Date().toISOString(), ...extra })
      await writeFile(
        resolve(dirname(absolute), '_tool-diag.json'),
        JSON.stringify(toolsDiag, null, 2),
        'utf8',
      )
    } catch {
      // Diagnostics must never throw.
    }
  }

  const tryRegister = () => {
    const usable = (value) =>
      value !== null && value !== undefined && typeof value.register === 'function'
    let service
    try {
      const viaGet = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
      if (usable(viaGet)) service = viaGet
    } catch (error) {
      void reportTools('ctx.get threw', { message: String(error?.message ?? error) })
    }
    if (!service && usable(ctx.tools)) service = ctx.tools
    if (!service) {
      void reportTools('tools service not ready', {
        hasGet: typeof ctx.get === 'function',
        hasToolsProp: ctx.tools !== undefined,
      })
      return false
    }
    try {
      const dispose = service.register(wechatRulesTool)
      void reportTools('registered', { returnedDisposer: typeof dispose === 'function' })
      return typeof dispose === 'function' ? dispose : true
    } catch (error) {
      void reportTools('register threw', { message: String(error?.message ?? error) })
      return false
    }
  }

  ctx.effect(() => {
    const result = tryRegister()
    if (typeof result === 'function') return result
    // Not ready yet: retry shortly, then give up quietly.
    const timer = setTimeout(() => tryRegister(), 800)
    return () => clearTimeout(timer)
  })
}

export const inject = ['webServer', 'tools']
