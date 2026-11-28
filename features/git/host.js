// dsh-dock · 功能模块【Git 管理】· 宿主半部
//
// 定位：一个只依赖 git 命令行的本地仓库工作台。面板能看历史、看工作区、
// 看差异、暂存与提交、推送——全部走 `git` 子进程，不引入任何 git 库依赖。
//
// RPC（webServer HTTP 路由，前缀 /dsh-dock/git）：
//   GET  /info          → { defaultDir, home, platform, gitVersion, available }
//   POST /repos         { dir, depth?, includeSubdirs? } → { root, repos:[...] }
//   POST /refs          { repo } → { head, branch, branches:{local,remote}, tags, remotes }
//   POST /resolve       { path } → { repo, repoName, relPath, isDirectory }（右键入口用，无需选目录）
//   POST /commits       { repo|repos, limit?, skip?, search?, author?, branch?, path? } → { results }
//   POST /commit        { repo, sha } → { commit }（含 diff 与文件清单）
//   POST /status        { repo } → { staged, unstaged, untracked, branch, ahead, behind }
//   POST /diff          { repo, sha?|staged?|untracked?, path? } → { files:[...] }
//   POST /file          { repo, path, sha? } → { path, content, truncated }
//   POST /stage         { repo, paths, unstage?, confirm:true }
//   POST /create-commit { repo, message, paths?, confirm:true } → { commit }
//   POST /push          { repo, remote?, branch?, confirm:true } → { output }
//
// 安全约定：
//   - 只接受绝对路径，拒绝含 NUL 的串；路径必须真实存在且是目录。
//   - 一律 execFile('git', [...]) 传参数组，绝不拼 shell 字符串，也不经 shell 执行。
//   - 仓库发现有条数与深度上限，避免误选家目录时把整盘扫一遍。
//   - 写操作（stage / create-commit / push）额外要求 confirm: true，防止误触。
//   - 路由挂在 /dsh-dock/git 前缀下，注册处显式 auth: 'required' 并把 peer 透传给信任栅栏。
import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { readBody, rejectUntrustedRequest, sendJson } from '../../src/host-core.js'

/** 普通 git 命令超时（毫秒）。 */
const GIT_TIMEOUT_MS = 15000

/** push 可能走网络，单独给更长的超时。 */
const GIT_PUSH_TIMEOUT_MS = 120000

/** 单条 git 命令输出上限（字节）。 */
const GIT_MAX_BUFFER = 32 * 1024 * 1024

/** 仓库发现：最大深度与最多返回条数（防止选中家目录时把整盘扫穿）。 */
const SCAN_MAX_DEPTH = 4
const SCAN_MAX_REPOS = 200

/** 发现时跳过的目录名：构建产物、依赖与 VCS 内部目录，进去也没有独立仓库。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode',
  'Pods', 'DerivedData', '.gradle', '.m2', 'coverage', '.pnpm-store', '.yarn',
])

/** 提交列表默认条数 / 上限。 */
const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

/** 一次 diff 最多回多少行（防止超大提交把面板卡死）。 */
const MAX_DIFF_LINES = 4000

/** 单文件预览最多回多少字节。 */
const MAX_FILE_BYTES = 512 * 1024

/** 提交列表字段分隔符（RS/US，正文里不会出现）。 */
const RS = '\u001e'
const US = '\u001f'

/** 提交列表的 pretty 格式：哈希 / 短哈希 / 作者 / 邮箱 / 作者时间 / 提交者 / 提交者时间 / 父提交 / 引用 / 标题 / 正文。 */
const LOG_FORMAT = ['%H', '%h', '%an', '%ae', '%aI', '%cn', '%cI', '%P', '%D', '%s', '%b'].join('%x1f') + '%x1e'

/**
 * 跑一条 git 命令。
 * @param {string} cwd 仓库目录（作为 -C 的目标）
 * @param {string[]} args git 子命令与参数
 * @param {{ timeout?: number, allowFail?: boolean }} [options]
 * @returns {Promise<string>} 标准输出（已去尾空白）
 */
function git(cwd, args, options = {}) {
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : GIT_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, '--no-pager', ...args],
      {
        timeout,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_PAGER: 'cat',
          GIT_OPTIONAL_LOCKS: '0',
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          // 有些命令（git diff --no-index / diff --quiet）用退出码表达「有差异」，
          // 调用方显式 allowFail 时照常返回 stdout。
          if (options.allowFail) {
            resolve(String(stdout || ''))
            return
          }
          const detail = String(stderr || '').trim() || (error && error.message) || String(error)
          reject(new Error(detail))
          return
        }
        resolve(String(stdout || ''))
      },
    )
  })
}

/** 路径是否可当作仓库目录使用：绝对路径、无 NUL、真实存在且是目录。 */
async function assertDirectory(path, label) {
  if (typeof path !== 'string' || path.length === 0) throw new Error((label || '路径') + '不能为空')
  if (path.includes('\0')) throw new Error((label || '路径') + '含非法字符')
  if (!isAbsolute(path)) throw new Error((label || '路径') + '必须是绝对路径：' + path)
  let info
  try {
    info = await fsp.stat(path)
  } catch {
    throw new Error((label || '路径') + '不存在或不可读：' + path)
  }
  if (!info.isDirectory()) throw new Error((label || '路径') + '不是目录：' + path)
  return path
}

/** 校验仓库路径并确认它确实是 git 仓库（有 .git 或处于工作树内）。 */
async function assertRepo(path) {
  await assertDirectory(path, '仓库目录')
  try {
    const top = (await git(path, ['rev-parse', '--show-toplevel'])).trim()
    return top.length > 0 ? top : path
  } catch (error) {
    throw new Error('不是 Git 仓库：' + path + '（' + ((error && error.message) || String(error)) + '）')
  }
}

/** 校验仓库内的相对路径：不许绝对路径、不许 .. 逃逸。 */
function assertRepoPath(path) {
  if (typeof path !== 'string' || path.length === 0) throw new Error('文件路径不能为空')
  if (path.includes('\0')) throw new Error('文件路径含非法字符')
  if (isAbsolute(path)) throw new Error('文件路径必须是仓库内的相对路径：' + path)
  const parts = path.split(/[\\/]+/)
  if (parts.some((p) => p === '..')) throw new Error('文件路径不允许跳出仓库：' + path)
  return path
}

/** 该目录自身是否是 git 仓库工作树（有 .git 文件或目录）。 */
async function isRepoRoot(dir) {
  try {
    const info = await fsp.stat(join(dir, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}

/** 相对路径转成用 / 分隔的展示串（Windows 反斜杠统一）。 */
function posixRel(from, to) {
  const rel = relative(from, to)
  if (rel === '') return '.'
  return rel.split(sep).join('/')
}

/**
 * 读一个仓库的摘要：当前分支、HEAD、工作区是否干净、最近一条提交。
 * 不是仓库（或 git 报错）时返回 null，调用方按「不是仓库」处理。
 */
async function repoSummary(dir) {
  let branch = ''
  let head = ''
  let dirty = 0
  let last = null
  try {
    branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  } catch {
    return null
  }
  try {
    head = (await git(dir, ['rev-parse', '--short', 'HEAD'])).trim()
  } catch {
    head = ''
  }
  try {
    const status = await git(dir, ['status', '--porcelain'])
    dirty = status.split('\n').filter((line) => line.trim().length > 0).length
  } catch {
    dirty = 0
  }
  if (head) {
    try {
      const raw = await git(dir, ['log', '-1', '--pretty=format:%h' + US + '%aI' + US + '%an' + US + '%s'])
      const parts = raw.split(US)
      if (parts.length >= 4) {
        last = { sha: parts[0], date: parts[1], author: parts[2], subject: parts[3] }
      }
    } catch {
      last = null
    }
  }
  return { branch, head, dirty, last }
}

/**
 * 在 root 下发现仓库：root 自身 + 指定深度内的子目录仓库。
 * 每个候选目录先判 .git 存在，再问 git 拿摘要，避免把普通目录当仓库。
 */
async function discoverRepos(root, depth, includeSubdirs) {
  const found = []
  const seen = new Set()
  const maxDepth = Math.min(Math.max(Number(depth) || 0, 0), SCAN_MAX_DEPTH)

  async function consider(dir) {
    if (found.length >= SCAN_MAX_REPOS) return
    if (seen.has(dir)) return
    seen.add(dir)
    if (!(await isRepoRoot(dir))) return
    const summary = await repoSummary(dir)
    if (summary === null) return
    found.push(Object.assign({
      path: dir,
      name: basename(dir) || dir,
      relPath: posixRel(root, dir),
      isRoot: dir === root,
    }, summary))
  }

  await consider(root)
  if (!includeSubdirs || maxDepth === 0) return found

  async function walk(dir, level) {
    if (level > maxDepth || found.length >= SCAN_MAX_REPOS) return
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= SCAN_MAX_REPOS) return
      if (!entry.isDirectory()) continue
      if (SKIP_DIRS.has(entry.name)) continue
      if (entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      await consider(child)
      await walk(child, level + 1)
    }
  }

  await walk(root, 1)
  return found
}

/** 把 git log 的原始输出解析成提交对象数组。 */
function parseLog(raw) {
  const commits = []
  for (const record of String(raw || '').split(RS)) {
    const text = record.replace(/^\n/, '')
    if (text.trim().length === 0) continue
    const parts = text.split(US)
    if (parts.length < 10) continue
    const body = parts.length > 10 ? parts.slice(10).join(US) : ''
    commits.push({
      sha: parts[0],
      shortSha: parts[1],
      author: parts[2],
      authorEmail: parts[3],
      authorDate: parts[4],
      committer: parts[5],
      committerDate: parts[6],
      parents: parts[7] ? parts[7].split(' ').filter(Boolean) : [],
      refs: parts[8] ? parts[8].split(',').map((x) => x.trim()).filter(Boolean) : [],
      subject: parts[9],
      body: body.trim(),
    })
  }
  return commits
}

/** 把 YYYY-MM-DD 或 ISO 时间转成 git 认识的 --since/--until 值；无效返回空串。 */
function normalizeDate(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  // 只接受日期与常见 ISO 形式，避免把任意字符串塞给 git
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?/.test(text)) return ''
  return text
}

/**
 * 读一个仓库的提交记录。
 * @param {string} repo 仓库目录
 * @param {{ limit?: number, skip?: number, search?: string, searchIn?: string, author?: string, branch?: string, path?: string, since?: string, until?: string }} options
 *   searchIn: 'message'（只搜说明，默认）| 'all'（说明 + 作者 + 哈希）
 */
async function readCommits(repo, options) {
  await assertDirectory(repo, '仓库目录')
  const limit = Math.min(Math.max(Number(options.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT)
  const skip = Math.max(Number(options.skip) || 0, 0)
  const args = ['log', '--no-color', '--pretty=format:' + LOG_FORMAT, '-n', String(limit)]
  if (skip > 0) args.push('--skip', String(skip))
  const search = typeof options.search === 'string' ? options.search.trim() : ''
  if (search) {
    if (options.searchIn === 'all') {
      // 同时匹配说明/正文/作者/哈希：--grep 与 --author 是「或」关系，用 --all-match 会变「且」，
      // 所以这里分开取两次再按顺序合并会打乱时间线——改用 pickaxe 风格的组合不可靠，
      // 直接在一次 log 里用多个 --grep（默认就是「或」）。
      args.push('--grep', search, '-i', '--author', search)
    } else {
      args.push('--grep', search, '-i')
    }
  }
  const author = typeof options.author === 'string' ? options.author.trim() : ''
  // searchIn=all 时 author 已作为关键词参与匹配，再叠一次会变成「且」，跳过
  if (author && options.searchIn !== 'all') args.push('--author', author)
  const since = normalizeDate(options.since)
  if (since) args.push('--since', since)
  const until = normalizeDate(options.until)
  if (until) args.push('--until', until)
  const branch = typeof options.branch === 'string' ? options.branch.trim() : ''
  args.push(branch || 'HEAD')
  // 路径过滤放在 -- 之后，避免和分支名混淆
  const path = typeof options.path === 'string' ? options.path.trim() : ''
  if (path) args.push('--', assertRepoPath(path))
  const raw = await git(repo, args)
  return parseLog(raw)
}

/** 把统一 diff 文本按文件切块并解析出每个 hunk 的行。 */
function parseDiff(raw) {
  const files = []
  let current = null
  let hunk = null
  const lines = String(raw || '').split('\n')
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) files.push(current)
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      current = {
        path: m ? m[2] : '',
        oldPath: m ? m[1] : '',
        status: 'modified',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      }
      hunk = null
      continue
    }
    if (current === null) continue
    if (line.startsWith('new file mode')) { current.status = 'added'; continue }
    if (line.startsWith('deleted file mode')) { current.status = 'deleted'; continue }
    if (line.startsWith('rename from ')) { current.oldPath = line.slice(12); current.status = 'renamed'; continue }
    if (line.startsWith('rename to ')) { current.path = line.slice(10); continue }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') { current.binary = true; continue }
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      hunk = {
        header: line,
        oldStart: m ? Number(m[1]) : 0,
        newStart: m ? Number(m[3]) : 0,
        lines: [],
      }
      current.hunks.push(hunk)
      continue
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ')) continue
    if (hunk === null) continue
    const kind = line.startsWith('+') ? '+' : line.startsWith('-') ? '-' : line.startsWith('\\') ? '\\' : ' '
    if (kind === '+') current.additions += 1
    else if (kind === '-') current.deletions += 1
    hunk.lines.push({ kind, text: line.slice(1) })
  }
  if (current) files.push(current)
  // 超大 diff 截断：保留前面的文件，标记 truncated
  let total = 0
  const kept = []
  for (const f of files) {
    let lines2 = 0
    for (const h of f.hunks) lines2 += h.lines.length
    if (total + lines2 > MAX_DIFF_LINES) {
      f.truncated = true
      kept.push(f)
      return { files: kept, truncated: true }
    }
    total += lines2
    kept.push(f)
  }
  return { files: kept, truncated: false }
}

/** 读一条提交的详情：说明、作者/提交者、变更文件与增删行数、完整 diff。 */
async function readCommit(repo, sha) {
  await assertDirectory(repo, '仓库目录')
  if (typeof sha !== 'string' || !/^[0-9a-fA-F]{4,64}$/.test(sha)) throw new Error('提交哈希不合法：' + sha)
  const meta = await git(repo, ['show', '-s', '--no-color', '--pretty=format:%H' + US + '%h' + US + '%an' + US + '%ae' + US + '%aI' + US + '%cn' + US + '%ce' + US + '%cI' + US + '%P' + US + '%D' + US + '%s' + US + '%b', sha])
  const parts = meta.split(US)
  if (parts.length < 11) throw new Error('无法解析提交信息：' + sha)
  const numstat = await git(repo, ['show', '--no-color', '--numstat', '--format=', sha])
  const files = []
  let additions = 0
  let deletions = 0
  for (const line of numstat.split('\n')) {
    if (line.trim().length === 0) continue
    const cols = line.split('\t')
    if (cols.length < 3) continue
    const added = cols[0] === '-' ? 0 : Number(cols[0]) || 0
    const removed = cols[1] === '-' ? 0 : Number(cols[1]) || 0
    additions += added
    deletions += removed
    files.push({ path: cols.slice(2).join('\t'), additions: added, deletions: removed })
  }
  let diff = { files: [], truncated: false }
  try {
    // 合并提交默认不展开 diff；--first-parent 取与第一个父提交的差异，正是用户想看的
    const raw = await git(repo, ['show', '--no-color', '--format=', '--patch', '--first-parent', sha])
    diff = parseDiff(raw)
  } catch {
    diff = { files: [], truncated: false }
  }
  return {
    sha: parts[0],
    shortSha: parts[1],
    author: parts[2],
    authorEmail: parts[3],
    authorDate: parts[4],
    committer: parts[5],
    committerEmail: parts[6],
    committerDate: parts[7],
    parents: parts[8] ? parts[8].split(' ').filter(Boolean) : [],
    refs: parts[9] ? parts[9].split(',').map((x) => x.trim()).filter(Boolean) : [],
    subject: parts[10],
    body: parts.slice(11).join(US).trim(),
    additions,
    deletions,
    files,
    diff,
  }
}


/**
 * 把任意路径解析成「所在仓库 + 仓库内相对路径」。
 * 用于右键「查看 Git 历史」：不需要选目录弹窗，服务器上没有原生对话框也能用。
 * @param {string} target 绝对路径（目录或文件）
 */
async function resolveRepoForPath(target) {
  if (typeof target !== 'string' || target.length === 0) throw new Error('路径不能为空')
  if (target.includes('\0')) throw new Error('路径含非法字符')
  if (!isAbsolute(target)) throw new Error('路径必须是绝对路径：' + target)
  let info
  try {
    info = await fsp.stat(target)
  } catch {
    throw new Error('路径不存在或不可读：' + target)
  }
  // 文件就取它所在的目录
  const dir = info.isDirectory() ? target : join(target, '..')
  let top = ''
  try {
    top = (await git(dir, ['rev-parse', '--show-toplevel'])).trim()
  } catch (error) {
    throw new Error('该路径不在任何 Git 仓库内：' + target + '（' + ((error && error.message) || String(error)) + '）')
  }
  if (!top) throw new Error('该路径不在任何 Git 仓库内：' + target)
  // git 返回的是**真实路径**（macOS 的 /var 是 /private/var 的符号链接）。
  // 直接用入参算相对路径会得到一串 ../，所以两边都先 realpath 再比。
  let realTarget = target
  let realTop = top
  try { realTarget = await fsp.realpath(target) } catch { /* 保持原值 */ }
  try { realTop = await fsp.realpath(top) } catch { /* 保持原值 */ }
  const rel = posixRel(realTop, realTarget)
  return {
    repo: top,
    repoName: basename(top) || top,
    // 相对仓库根的路径；'..' 表示目标在仓库之上（理论上不会发生）
    relPath: rel,
    isDirectory: info.isDirectory(),
    exists: true,
  }
}

/** 读引用：当前分支、本地/远端分支、标签、远端。 */
async function readRefs(repo) {
  await assertDirectory(repo, '仓库目录')
  let head = ''
  let branch = ''
  let detached = false
  try {
    branch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    detached = branch === 'HEAD'
  } catch {
    branch = ''
  }
  try {
    head = (await git(repo, ['rev-parse', '--short', 'HEAD'])).trim()
  } catch {
    head = ''
  }
  const out = { head, branch, detached, local: [], remote: [], tags: [], remotes: [], upstream: '', ahead: 0, behind: 0 }
  try {
    const raw = await git(repo, ['for-each-ref', '--format=%(refname)' + US + '%(refname:short)' + US + '%(objectname:short)' + US + '%(committerdate:iso-strict)' + US + '%(subject)', 'refs/heads', 'refs/remotes', 'refs/tags'])
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const p = line.split(US)
      if (p.length < 5) continue
      const [full, short, sha, date, subject] = p
      const row = { name: short, full, sha, date, subject }
      if (full.startsWith('refs/heads/')) out.local.push(row)
      else if (full.startsWith('refs/remotes/')) out.remote.push(row)
      else if (full.startsWith('refs/tags/')) out.tags.push(row)
    }
  } catch { /* 空仓库：没有任何引用 */ }
  try {
    const list = await git(repo, ['remote'])
    out.remotes = list.split('\n').map((x) => x.trim()).filter(Boolean)
  } catch { out.remotes = [] }
  try {
    const up = (await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim()
    out.upstream = up
    const counts = await git(repo, ['rev-list', '--left-right', '--count', up + '...HEAD'])
    const m = counts.trim().split(/\s+/)
    out.behind = Number(m[0]) || 0
    out.ahead = Number(m[1]) || 0
  } catch { out.upstream = '' }
  return out
}

/** 解析 git status --porcelain=v1 -z 的输出。 */
function parseStatus(raw) {
  const entries = []
  const parts = String(raw || '').split('\0')
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i]
    if (!item || item.length < 4) continue
    const x = item[0]
    const y = item[1]
    const path = item.slice(3)
    // 重命名/复制：下一个 NUL 段是原路径
    let origPath = ''
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = parts[i + 1] || ''
      i += 1
    }
    entries.push({
      path,
      origPath,
      index: x,
      worktree: y,
      staged: x !== ' ' && x !== '?',
      untracked: x === '?',
      conflicted: x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D'),
    })
  }
  return entries
}

/** 工作区状态：分支、领先落后、暂存区与未暂存改动。 */
async function readStatus(repo) {
  await assertRepo(repo)
  const refs = await readRefs(repo)
  const raw = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const entries = parseStatus(raw)
  return {
    branch: refs.branch,
    head: refs.head,
    detached: refs.detached,
    upstream: refs.upstream,
    ahead: refs.ahead,
    behind: refs.behind,
    entries,
    stagedCount: entries.filter((e) => e.staged).length,
    unstagedCount: entries.filter((e) => !e.staged && !e.untracked).length,
    untrackedCount: entries.filter((e) => e.untracked).length,
  }
}

/**
 * 读差异：三种来源之一——某条提交（sha）、暂存区（staged）、工作区（默认）。
 * path 给定时只看该文件。
 */
async function readDiff(repo, options) {
  await assertRepo(repo)
  const args = ['diff', '--no-color', '--no-ext-diff', '--patch']
  const sha = typeof options.sha === 'string' ? options.sha.trim() : ''
  const staged = options.staged === true
  const untracked = options.untracked === true
  let target = ''
  if (sha) {
    if (!/^[0-9a-fA-F]{4,64}$/.test(sha)) throw new Error('提交哈希不合法：' + sha)
    // 提交 → 与第一个父提交比较；根提交用 --root
    args.push('--first-parent', sha + '^!')
    target = sha
  } else if (untracked) {
    // 未跟踪文件：用 --no-index 对空文件比，得到整份内容作为新增
    const path = assertRepoPath(options.path)
    const full = join(repo, path)
    const raw = await git(repo, ['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', full], { allowFail: true })
    return { target: path, source: 'untracked', truncated: false, files: parseDiff(raw).files }
  } else {
    if (staged) args.push('--cached')
    target = staged ? 'staged' : 'worktree'
    const path = typeof options.path === 'string' && options.path.trim() ? options.path.trim() : ''
    if (path) args.push('--', assertRepoPath(path))
  }
  const raw = await git(repo, args, { allowFail: true })
  const parsed = parseDiff(raw)
  return { target, source: sha ? 'commit' : staged ? 'staged' : 'worktree', truncated: parsed.truncated, files: parsed.files }
}

/** 读仓库内某个文件的文本内容（可指定提交）。 */
async function readFile(repo, options) {
  await assertRepo(repo)
  const path = assertRepoPath(options.path)
  const sha = typeof options.sha === 'string' ? options.sha.trim() : ''
  let content = ''
  if (sha) {
    if (!/^[0-9a-fA-F]{4,64}$/.test(sha)) throw new Error('提交哈希不合法：' + sha)
    content = await git(repo, ['show', sha + ':' + path])
  } else {
    const full = join(repo, path)
    const info = await fsp.stat(full)
    if (info.size > MAX_FILE_BYTES) {
      content = (await fsp.readFile(full)).subarray(0, MAX_FILE_BYTES).toString('utf8')
      return { path, sha, content, truncated: true, size: info.size }
    }
    content = await fsp.readFile(full, 'utf8')
    return { path, sha, content, truncated: false, size: info.size }
  }
  const truncated = content.length > MAX_FILE_BYTES
  return { path, sha, content: truncated ? content.slice(0, MAX_FILE_BYTES) : content, truncated, size: content.length }
}

/** 暂存 / 取消暂存指定文件。 */
async function stageFiles(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const paths = Array.isArray(options.paths) ? options.paths : []
  if (paths.length === 0) throw new Error('至少指定一个文件')
  const clean = paths.map(assertRepoPath)
  if (options.unstage === true) {
    await git(top, ['reset', '--', ...clean])
  } else {
    // 新文件与已跟踪文件统一用 add；删除的文件也由 add -A 覆盖
    await git(top, ['add', '--', ...clean])
  }
  return readStatus(top)
}

/** 提交暂存内容（或指定的文件）。 */
async function createCommit(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const message = typeof options.message === 'string' ? options.message.trim() : ''
  if (message.length === 0) throw new Error('提交说明不能为空')
  const paths = Array.isArray(options.paths) ? options.paths : []
  if (paths.length > 0) {
    // 只提交指定文件：先单独暂存，再提交这些路径
    const clean = paths.map(assertRepoPath)
    await git(top, ['add', '--', ...clean])
    await git(top, ['commit', '-m', message, '--', ...clean])
  } else {
    const staged = await git(top, ['diff', '--cached', '--name-only'])
    if (staged.trim().length === 0) throw new Error('暂存区没有可提交的改动')
    await git(top, ['commit', '-m', message])
  }
  const sha = (await git(top, ['rev-parse', '--short', 'HEAD'])).trim()
  const detail = await readCommit(top, sha)
  return { repo: top, commit: detail }
}

/** 推送到远端。 */
async function pushRepo(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const remote = typeof options.remote === 'string' ? options.remote.trim() : ''
  const branch = typeof options.branch === 'string' ? options.branch.trim() : ''
  const args = ['push']
  if (remote) args.push(remote)
  if (branch) args.push(branch)
  const output = await git(top, args, { timeout: GIT_PUSH_TIMEOUT_MS, allowFail: true })
  return { repo: top, remote: remote || '(默认)', branch: branch || '(当前分支)', output: output.trim() }
}

/** 读取 git 版本（面板用来提示环境是否就绪）。 */
async function gitVersion() {
  try {
    return (await git(process.cwd(), ['--version'])).trim()
  } catch {
    return ''
  }
}

/** 统一的 JSON 错误响应。 */
function fail(res, status, message, code) {
  sendJson(res, status, { ok: false, error: { code: code || 'git-error', message } })
}

/** 路由主体：按 URL 末段分发。 */
async function handleGit(req, res) {
  let url
  try {
    url = new URL(req.url || '/', 'http://dsh.internal')
  } catch {
    fail(res, 400, '请求地址无法解析')
    return
  }
  const method = url.pathname.replace(/^\/dsh-dock\/git\/?/, '').split('/')[0] || ''

  try {
    if (method === 'info' && (req.method === 'GET' || req.method === 'POST')) {
      // info 不需要请求体：GET 直接返回，POST 读空体避免连接上残留未消费数据
      if (req.method === 'POST') await readBody(req).catch(() => ({}))
      const version = await gitVersion()
      sendJson(res, 200, {
        ok: true,
        data: {
          defaultDir: process.cwd(),
          home: homedir(),
          platform: process.platform,
          gitVersion: version,
          available: version.length > 0,
        },
      })
      return
    }

    if (req.method !== 'POST') {
      fail(res, 405, '只支持 POST（info 除外）', 'method-not-allowed')
      return
    }
    const body = await readBody(req)

    if (method === 'repos') {
      const root = await assertDirectory(body && body.dir, '查询目录')
      const depth = Number(body && body.depth)
      const includeSubdirs = body ? body.includeSubdirs !== false : true
      const repos = await discoverRepos(root, Number.isFinite(depth) ? depth : 3, includeSubdirs)
      sendJson(res, 200, { ok: true, data: { root, repos } })
      return
    }

    if (method === 'resolve') {
      const resolved = await resolveRepoForPath(body && body.path)
      sendJson(res, 200, { ok: true, data: resolved })
      return
    }

    if (method === 'refs') {
      const refs = await readRefs(await assertRepo(body && body.repo))
      sendJson(res, 200, { ok: true, data: refs })
      return
    }

    if (method === 'status') {
      const status = await readStatus(body && body.repo)
      sendJson(res, 200, { ok: true, data: status })
      return
    }

    if (method === 'diff') {
      const repo = await assertRepo(body && body.repo)
      const diff = await readDiff(repo, body || {})
      sendJson(res, 200, { ok: true, data: diff })
      return
    }

    if (method === 'file') {
      const repo = await assertRepo(body && body.repo)
      const file = await readFile(repo, body || {})
      sendJson(res, 200, { ok: true, data: file })
      return
    }

    if (method === 'stage') {
      const status = await stageFiles(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: status })
      return
    }

    if (method === 'create-commit') {
      const result = await createCommit(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'push') {
      const result = await pushRepo(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'authors') {
      // 提交人下拉的可选值：取最近一批提交里的作者，去重后按出现次数排序
      const repo = body && body.repo
      if (!repo) { fail(res, 400, '缺少仓库路径', 'no-repo'); return }
      await assertDirectory(repo, '仓库目录')
      const raw = await git(repo, ['log', '--no-color', '--pretty=format:%an', '-n', '500', 'HEAD'])
      const counts = new Map()
      for (const line of String(raw || '').split('\n')) {
        const name = line.trim()
        if (!name) continue
        counts.set(name, (counts.get(name) || 0) + 1)
      }
      const authors = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 100)
        .map(([name, count]) => ({ name, count }))
      sendJson(res, 200, { ok: true, data: { authors } })
      return
    }

    if (method === 'commits') {
      const single = body && typeof body.repo === 'string' && body.repo.length > 0
      if (single) {
        const commits = await readCommits(body.repo, body)
        sendJson(res, 200, { ok: true, data: { results: [{ repo: body.repo, ok: true, commits }] } })
        return
      }
      const list = Array.isArray(body && body.repos) ? body.repos : []
      if (list.length === 0) {
        fail(res, 400, '至少选择一个仓库', 'no-repo')
        return
      }
      if (list.length > 20) {
        fail(res, 400, '一次最多查询 20 个仓库', 'too-many-repos')
        return
      }
      const results = []
      for (const repo of list) {
        try {
          const commits = await readCommits(repo, body)
          results.push({ repo, ok: true, commits })
        } catch (error) {
          results.push({ repo, ok: false, error: (error && error.message) || String(error), commits: [] })
        }
      }
      sendJson(res, 200, { ok: true, data: { results } })
      return
    }

    if (method === 'commit') {
      const commit = await readCommit(body && body.repo, body && body.sha)
      sendJson(res, 200, { ok: true, data: { commit } })
      return
    }

    fail(res, 404, '未知接口：' + method, 'method-not-found')
  } catch (error) {
    fail(res, 500, (error && error.message) || String(error))
  }
}

/** 功能注册表条目：index.js 组装 FEATURES 时使用。 */
export const feature = {
  id: 'git',
  name: 'Git 管理',
  description: '仓库工作台：历史与工作区浏览、差异预览、暂存提交与推送',
  // 只读浏览无副作用，默认打开；写操作仍需面板里显式确认
  defaultEnabled: true,
  setup(ctx) {
    const webServer = ctx.get('webServer')
    if (webServer === undefined) throw new Error('webServer 服务不可用，无法提供 Git 管理路由')
    const dispose = webServer.register({
      kind: 'prefix',
      auth: 'required',
      path: '/dsh-dock/git',
      handler: (req, res, peer) => {
        if (rejectUntrustedRequest(ctx, req, res, peer)) return
        void handleGit(req, res)
      },
    })
    return () => {
      try { dispose() } catch { /* 已卸载 */ }
    }
  },
}

export {
  parseLog, parseDiff, parseStatus, discoverRepos, readCommits, readCommit,
  readRefs, readStatus, readDiff, readFile, stageFiles, createCommit, pushRepo,
  resolveRepoForPath,
  repoSummary, assertDirectory, assertRepo, assertRepoPath,
}
