/**
 * Host side of the editor plugin.
 *
 * The editor owns the document as a whole string; this side only stores and
 * serves it.
 *
 * GET  /dsh-html-studio/article  returns the current article HTML verbatim, plus the
 *                           list of editable anchors the editor can act on.
 * POST /dsh-html-studio/article  writes the whole document back:
 *                           `{ html: "<full html>" }`.
 *
 * Working on the whole document (rather than per-run edits) is what makes undo
 * and redo trivial and exact on the editor: the history is a list of whole
 * documents, and a restore is a single write.
 */

import { readFile, writeFile, readdir, unlink, mkdir, stat, copyFile, rename } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { resolve, sep, dirname, basename, extname } from 'node:path'

export const name = 'dsh-html-studio'

const ARTICLE_REL = '公众号排版/HTML Studio 文章.html'
const ROUTE = '/dsh-html-studio/article'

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
    return list.filter((row) => row && typeof row.name === 'string')
  } catch {
    return []
  }
}

/** Records that a file was opened or saved, keeping the newest first. */
async function touchManifest(articleAbsolute, name) {
  const path = manifestPath(articleAbsolute)
  const list = await readManifest(articleAbsolute)
  const rest = list.filter((row) => row.name !== name)
  const next = [{ name, at: Date.now() }, ...rest].slice(0, MANIFEST_LIMIT)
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
function revealInFileManager(target) {
  if (process.platform === 'win32') {
    // /select, highlights the file itself rather than just opening the folder.
    spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
  spawn(cmd, [process.platform === 'darwin' ? '-R' : target], { detached: true, stdio: 'ignore' }).unref()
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
        sendJson(403, { ok: false, code: 'html-studio/outside', message: '路径越界' })
        return
      }
      try {
        const recorded = await readManifest(absolute)
        const dir = dirname(absolute)
        const rows = await Promise.all(
          recorded.map(async (row) => {
            try {
              const info = await stat(resolve(dir, row.name))
              return { name: row.name, bytes: info.size, mtime: info.mtimeMs, at: row.at ?? info.mtimeMs }
            } catch {
              // The file is gone; keep it out of the list.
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
        sendJson(403, { ok: false, code: 'html-studio/outside', message: '路径越界' })
        return
      }
      const dir = dirname(absolute)
      const url = new URL(req.url ?? '/', 'http://localhost')
      const action = url.searchParams.get('do') ?? ''
      const name = url.searchParams.get('name') ?? ''

      try {
        if (action === 'new') {
          const wanted = String(url.searchParams.get('title') ?? '').trim() || '未命名'
          const safeTitle = wanted.replace(/[\\/:*?"<>|]/g, '')
          const fileName = await uniqueName(dir, safeTitle, '.html')
          await writeFile(resolve(dir, fileName), BLANK_ARTICLE, 'utf8')
          await touchManifest(absolute, fileName).catch(() => {})
          sendJson(200, { ok: true, name: fileName })
          return
        }

        const target = safeSibling(absolute, name)
        if (!target) {
          sendJson(400, { ok: false, code: 'html-studio/bad-file', message: '文件名不合法' })
          return
        }

        if (action === 'duplicate') {
          const stem = basename(target, extname(target))
          const copyName = await uniqueName(dir, `${stem} 副本`, extname(target))
          await copyFile(target, resolve(dir, copyName))
          await touchManifest(absolute, copyName).catch(() => {})
          sendJson(200, { ok: true, name: copyName })
          return
        }

        if (action === 'reveal') {
          await stat(target)
          revealInFileManager(target)
          sendJson(200, { ok: true })
          return
        }

        if (action === 'rename') {
          const wanted = String(url.searchParams.get('to') ?? '').trim()
          if (!wanted) {
            sendJson(400, { ok: false, code: 'html-studio/bad-name', message: '名字不能为空' })
            return
          }
          // Strip characters Windows forbids in a filename, then keep the
          // original extension so the article stays an .html file.
          const safe = wanted.replace(/[\\/:*?"<>|]/g, '')
          const ext = extname(target)
          const nextName = safe.toLowerCase().endsWith(ext.toLowerCase()) ? safe : `${safe}${ext}`
          const nextPath = safeSibling(absolute, nextName)
          if (!nextPath) {
            sendJson(400, { ok: false, code: 'html-studio/bad-name', message: '名字不合法' })
            return
          }
          if (nextName === basename(target)) {
            sendJson(200, { ok: true, name: nextName })
            return
          }
          // Refuse to overwrite an existing article by accident.
          const exists = await stat(nextPath).then(() => true).catch(() => false)
          if (exists) {
            sendJson(409, { ok: false, code: 'html-studio/exists', message: `已存在「${nextName}」` })
            return
          }
          const oldName = basename(target)
          await rename(target, nextPath)
          // Rewrite the manifest entry in place. Entries are also deduplicated
          // by name and pruned to files that exist, so a stale row left behind
          // by an older build cannot turn into a duplicate on screen.
          const rows = await readManifest(absolute)
          const hit = rows.find((row) => row.name === oldName)
          const updated = rows
            .filter((row) => row.name !== oldName)
            .concat(hit ? [{ ...hit, name: nextName }] : [{ name: nextName, at: Date.now() }])
          const deduped = []
          const seen = new Set()
          for (const row of updated) {
            if (seen.has(row.name)) continue
            const stillThere = await stat(resolve(dir, row.name)).then(() => true).catch(() => false)
            if (!stillThere) continue
            seen.add(row.name)
            deduped.push(row)
          }
          await writeFile(
            manifestPath(absolute),
            JSON.stringify({ files: deduped }, null, 2),
            'utf8',
          )
          sendJson(200, { ok: true, name: nextName })
          return
        }

        if (action === 'delete') {
          const moved = await moveToTrash(absolute, target)
          sendJson(200, { ok: true, trashed: moved })
          return
        }

        sendJson(400, { ok: false, code: 'html-studio/bad-action', message: `未知操作：${action}` })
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
            sendJson(400, { ok: false, code: 'html-studio/bad-body', message: 'html 字段缺失' })
            return
          }
          const wanted = typeof body?.file === 'string' ? body.file : ''
          const target = wanted ? safeSibling(absolute, wanted) : absolute
          if (!target) {
            sendJson(400, { ok: false, code: 'html-studio/bad-file', message: '文件名不合法' })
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
              code: 'html-studio/shrink',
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
        const target = wanted ? safeSibling(absolute, wanted) : absolute
        if (!target) {
          sendJson(400, { ok: false, code: 'html-studio/bad-file', message: '文件名不合法' })
          return
        }
        const html = await readFile(target, 'utf8')
        // Opening counts as using it: the file belongs in the list from now on.
        if (wanted) await touchManifest(absolute, wanted).catch(() => {})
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
}

export const inject = ['webServer']
