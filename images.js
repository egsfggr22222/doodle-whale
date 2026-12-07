/**
 * 用户发来的图片 —— now-image / image-save（搬自 new1）。
 *
 * 用户贴进对话的图片有确定路径，不需要去缓存目录里靠特征猜：
 * 会话记录里有 `attachmentId = sha256:<64 hex>`，附件仓按「前 2 位当目录、
 * 其余当文件名」存放。读会话记录拿 id，再拼路径，一步到位。
 *
 * 为什么值得这样绕：这是唯一能保证「拿到的是用户真正发的那张原图」的路子。
 * 猜缓存文件名或按尺寸匹配，在有多张图时必然出错。
 */

import { chmodSync, existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** DSH 家目录。 */
function dshHome() {
  const explicit = String(process.env.DSH_HOME ?? '').trim()
  return explicit !== '' ? explicit : join(homedir(), '.dsh')
}

function sessionsRoot() {
  return join(dshHome(), 'sessions')
}

function objectsRoot() {
  return join(dshHome(), 'attachments', 'v1', 'objects')
}

/** 用户发来的图落到这里；finish 会清空它。 */
function inboxDir() {
  return join(HERE, 'data', 'inbox')
}

/** `sha256:<hex>` -> 附件仓里的绝对路径；格式不对返回空串。 */
function objectPath(attachmentId) {
  const hex = String(attachmentId ?? '').split(':').pop().trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/u.test(hex)) return ''
  return join(objectsRoot(), hex.slice(0, 2), hex)
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 解压会话文件。
 *
 * 会话文件是**多帧** zstd 拼接（每写一段就是新的一帧），zstdDecompressSync
 * 直接吃整个文件只会解出第一帧，后面几百帧全丢。所以先按魔数切帧，再逐帧解。
 * 魔数在压缩数据里极少出现，真撞上了就合并到下一帧重试，而不是把整份记录
 * 判为坏文件。
 */
export function readSessionText(buf) {
  if (buf.length === 0) return ''
  if (buf.indexOf(ZSTD_MAGIC) !== 0) return buf.toString('utf8')

  const offsets = []
  let at = 0
  while (at < buf.length) {
    const found = buf.indexOf(ZSTD_MAGIC, at)
    if (found < 0) break
    offsets.push(found)
    at = found + ZSTD_MAGIC.length
  }

  let text = ''
  let start = 0
  while (start < offsets.length) {
    let end = start + 1
    let decoded = null
    while (end <= offsets.length) {
      const from = offsets[start]
      const to = end < offsets.length ? offsets[end] : buf.length
      try {
        decoded = zstdDecompressSync(buf.subarray(from, to)).toString('utf8')
        break
      } catch {
        end += 1
      }
    }
    if (decoded === null) break
    text += decoded
    start = end
  }
  return text
}

/** 所有会话文件，最新的排前面。 */
export async function sessionFiles() {
  const root = sessionsRoot()
  const out = []
  const workspaces = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const wdir = join(root, workspace.name)
    const sessions = await readdir(wdir, { withFileTypes: true }).catch(() => [])
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const file = join(wdir, session.name, 'session.v4.jsonl.zstd')
      const info = await stat(file).catch(() => null)
      if (info === null || !info.isFile()) continue
      out.push({ sessionId: session.name, workspace: workspace.name, path: file, mtimeMs: info.mtimeMs })
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out
}

/**
 * 选一个会话。
 *
 * 留空时优先用当前会话（插件跑在 DSH 里，环境里有 DSH_SESSION_ID），
 * 拿不到才退到「最近修改的那个」——「最近修改」在多会话并行时不一定对。
 */
export async function pickSession(session) {
  const all = await sessionFiles()
  if (all.length === 0) throw new Error(`找不到任何会话文件：${sessionsRoot()}`)
  const needle = String(session ?? '').trim()
  if (needle === '') {
    const current = String(process.env.DSH_SESSION_ID ?? '').trim()
    if (current !== '') {
      const hit = all.find((item) => item.sessionId === current)
      if (hit !== undefined) return hit
    }
    return all[0]
  }
  const hit = all.find((item) => item.sessionId.includes(needle) || item.path.includes(needle))
  if (hit === undefined) throw new Error(`没有匹配这个字符串的会话：${needle}`)
  return hit
}

/** 会话里用户发来的全部图片，按发来的先后排序。 */
export async function imagesInSession(session) {
  const info = await pickSession(session)
  const text = readSessionText(await readFile(info.path))
  const images = []
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event
    try { event = JSON.parse(trimmed) } catch { continue }
    if (event?.type !== 'user/message') continue
    const content = event?.data?.content
    if (!Array.isArray(content)) continue
    for (const item of content) {
      if (item?.type !== 'image') continue
      const attachment = item.attachment ?? {}
      const attachmentId = String(attachment.attachmentId ?? '')
      images.push({
        seq: event.seq,
        time: event.time,
        name: String(attachment.name ?? ''),
        mediaType: String(attachment.mediaType ?? ''),
        width: attachment.width,
        height: attachment.height,
        bytes: attachment.bytes,
        attachmentId,
        path: objectPath(attachmentId),
      })
    }
  }
  images.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  return { session: info, images }
}

/** 读 PNG 头拿真实宽高。 */
function pngSize(bytes) {
  try {
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) }
    }
  } catch { /* 不是 PNG */ }
  return null
}

/**
 * 把用户发来的某张图落到 data/inbox/，返回可直接交给 mark 的路径。
 *
 * index：-1 最近一张（默认）；0 第一张；正数按 1 起。
 */
export async function saveUserImage(args) {
  const data = await imagesInSession(args?.session)
  const list = data.images
  if (list.length === 0) {
    throw new Error(`这个会话里没有用户发来的图片：${data.session.sessionId}`)
  }

  const raw = args?.index
  const index = Number.isInteger(raw) ? raw : -1
  let picked
  if (index === -1) {
    picked = list[list.length - 1]
  } else if (index === 0) {
    picked = list[0]
  } else if (index > 0) {
    if (index > list.length) {
      throw new Error(`一共只有 ${list.length} 张图片，取不到第 ${index} 张`)
    }
    picked = list[index - 1]
  } else {
    throw new Error('index 只能是 -1（最近一张）、0（第一张）或从 1 开始的正数')
  }

  if (picked.path === '') {
    throw new Error(`图片的 attachmentId 不是合法哈希：${picked.attachmentId}`)
  }
  const source = await stat(picked.path).catch(() => null)
  if (source === null || !source.isFile()) {
    throw new Error(`附件仓里没有这张图（可能已被清理）：${picked.path}`)
  }

  const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
  let target = String(args?.output ?? '').trim()
  if (target === '') target = join(inboxDir(), `user-image-${stamp}-${index}.png`)
  await mkdir(dirname(target), { recursive: true })

  if (existsSync(target) && args?.overwrite !== true) {
    const dot = target.lastIndexOf('.')
    const stem = dot > 0 ? target.slice(0, dot) : target
    const ext = dot > 0 ? target.slice(dot) : ''
    let counter = 2
    while (existsSync(`${stem}-${counter}${ext}`)) counter += 1
    target = `${stem}-${counter}${ext}`
  }

  // WARNING: DSH 把附件原件标成只读，copyFile 覆盖已存在的只读文件会 EPERM
  // 失败 —— 即使调用方要求 overwrite（那个标志只跳过上面的存在检查，绕不过
  // 文件属性）。所以要求覆盖时先把只读位清掉。
  if (args?.overwrite === true && existsSync(target)) {
    try { chmodSync(target, 0o666) } catch { /* 不是只读，或者已经不在了 */ }
  }
  await copyFile(picked.path, target)
  const bytes = await readFile(target)
  const size = pngSize(bytes)

  return {
    ok: true,
    path: target,
    name: picked.name !== '' ? picked.name : basename(target),
    width: size?.w ?? picked.width,
    height: size?.h ?? picked.height,
    bytes: bytes.length,
    mediaType: picked.mediaType,
    sessionId: data.session.sessionId,
    seq: picked.seq,
    index,
    total: list.length,
  }
}

const NOW_IMAGE_DESCRIPTION = [
  'now-image: the picture the user just sent, as a real file path.',
  '',
  'Use this as step 0 whenever the user pastes a picture and asks something about',
  'it ("mark X", "where is Y"). It reads the session record, takes the',
  'attachment id, and copies the original into the companion inbox. Nothing is',
  'guessed from cache filenames or image dimensions.',
  '',
  'Returns `path` — pass that straight to `find` / `pencil annotate` as `image`, and',
  'every coordinate you give afterwards is that picture\'s own pixels.',
  '',
  'Arguments:',
  '  session  a session id or path fragment; empty uses the current session',
  '  index    -1 the newest picture (default), 0 the first, or 1-based',
  '  task     reuse an existing task workspace instead of opening a new one',
  '',
  'This is the same lookup as `image-save`; `image-save` just also takes an',
  'explicit `output` path.',
].join('\n')

const IMAGE_SAVE_DESCRIPTION = [
  'image-save: same lookup as now-image, but you choose where the file lands.',
  '',
  'Default output is the companion inbox; pass `output` to write somewhere else.',
  'The returned `path` is what the drawing tools want as `image`.',
].join('\n')

/**
 * 注册 now-image / image-save。
 * @param ctx - 调用方作用域。
 * @param registry - tools 注册表。
 * @param openTask - 由调用方提供的「开一个任务工作区」函数（draw.js 实现）。
 */
export function registerImageTools(ctx, registry, openTask) {
  if (registry === undefined || typeof registry.register !== 'function') return

  ctx.effect(() => registry.register({
    name: 'now-image',
    description: NOW_IMAGE_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'Session id or path fragment; empty uses the current session.' },
        index: {
          type: 'integer',
          description: '-1 the newest picture (default), 0 the first, or 1-based position.',
        },
        task: { type: 'string', description: 'Reuse an existing task workspace.' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          task: { type: 'string' },
          path: { type: 'string' },
          name: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          bytes: { type: 'integer' },
          sessionId: { type: 'string' },
          seq: { type: 'integer' },
          index: { type: 'integer' },
          total: { type: 'integer' },
          reason: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        if (value.ok === false) {
          return [{ type: 'text', text: `now-image: ${value.reason}${value.detail ? ` — ${value.detail}` : ''}` }]
        }
        return [{
          type: 'text',
          text: `now-image: ${value.width}x${value.height} at ${value.path}`
            + `（会话里第 ${value.index === -1 ? value.total : value.index}/${value.total} 张, task ${value.task}）。`
            + ' 把这个路径当 `image` 交给标注工具。'
            + ' ⚠ 这个 inbox 路径会在 finish 时消失 —— 之后再想用要重新调 now-image（或用 data/sources/），别复用旧路径。',
        }]
      },
    },
    async execute(args) {
      const taskId = typeof args?.task === 'string' && args.task.trim() !== ''
        ? args.task.trim()
        : (typeof openTask === 'function' ? await openTask() : 'loose')
      const saved = await saveUserImage(args)
      return { ...saved, task: taskId }
    },
  }), 'doodle-whale: now-image tool')

  ctx.effect(() => registry.register({
    name: 'image-save',
    description: IMAGE_SAVE_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'Session id or path fragment; empty uses the current session.' },
        index: {
          type: 'integer',
          description: '-1 the newest picture (default), 0 the first, or 1-based position.',
        },
        output: { type: 'string', description: 'Target file path; empty writes into the companion inbox.' },
        overwrite: { type: 'boolean', description: 'Overwrite the target when it already exists.' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          name: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          bytes: { type: 'integer' },
          sessionId: { type: 'string' },
          seq: { type: 'integer' },
          index: { type: 'integer' },
          total: { type: 'integer' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        return [{
          type: 'text',
          text: `image-save: ${value.width}x${value.height} written to ${value.path}`,
        }]
      },
    },
    async execute(args) {
      return saveUserImage(args)
    },
  }), 'doodle-whale: image-save tool')
}