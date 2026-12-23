import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  opendir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises"
import path from "node:path"

import remarkParse from "remark-parse"
import { unified } from "unified"
import { visit } from "unist-util-visit"
import { parseDocument, parse as parseYaml } from "yaml"

export const DEFAULT_IGNORED_DIRECTORIES = [".git", ".obsidian", ".trash"]

// Every attachment a published note uses is published under this one folder, by file name, so
// the site never shows the folders the attachments live in inside the vault (D-103).
export const ATTACHMENTS_FOLDER = "attachments"

const FRONTMATTER_PATTERN = /^---[\t ]*\r?\n([\s\S]*?)\r?\n---[\t ]*(?:\r?\n|$)/
const WIKILINK_PATTERN = /(!?)\[\[([^\]]+)\]\]/g
const HTML_REFERENCE_PATTERN = /(?:src|href)=["']([^"']+)["']/gi
// The separator between a wikilink's target and its label; in a table cell Obsidian writes it
// escaped, `\|`, since a bare `|` ends the cell.
const WIKILINK_LABEL_SEPARATOR = /\\?\|/
const FRONTMATTER_ASSET_FIELDS = ["cover", "image", "socialImage"]

function toPosixPath(value) {
  return value.split(path.sep).join("/")
}

function foldPath(value) {
  return value.toLocaleLowerCase("en-US")
}

function isMarkdown(relativePath) {
  return path.posix.extname(relativePath).toLocaleLowerCase("en-US") === ".md"
}

function isExternalReference(value) {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(value)
}

function isInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..")
}

async function hashFile(filePath) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest("hex")
}

function hashBuffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex")
}

async function walkVault(root, ignoredDirectoryNames) {
  const files = []
  const ignored = new Set(ignoredDirectoryNames.map(foldPath))

  async function walk(directory, relativeDirectory = "") {
    const handle = await opendir(directory)
    for await (const entry of handle) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
      const absolutePath = path.join(directory, entry.name)

      if (entry.isSymbolicLink()) {
        continue
      }

      if (entry.isDirectory()) {
        if (!ignored.has(foldPath(entry.name))) {
          await walk(absolutePath, relativePath)
        }
        continue
      }

      if (entry.isFile()) {
        files.push({ relativePath, sourcePath: absolutePath })
      }
    }
  }

  await walk(root)
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en"))
  return files
}

function parseFrontmatter(relativePath, source) {
  const match = source.match(FRONTMATTER_PATTERN)
  if (!match) {
    return { data: {}, frontmatterYaml: null, body: source, warning: null }
  }

  const body = source.slice(match[0].length)
  try {
    const parsed = parseYaml(match[1])
    const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
    return { data, frontmatterYaml: match[1], body, warning: null }
  } catch (error) {
    // Only the position: the parser's own message quotes the note's text, which must not end up
    // in the server's logs (D-106). The frontmatter starts on the file's second line.
    const position = error.linePos?.[0]
    const where = position ? ` at line ${position.line + 1}, column ${position.col}` : ""
    return {
      data: {},
      frontmatterYaml: null,
      body,
      warning: `${relativePath}: invalid YAML frontmatter${where}; treated as unpublished`,
    }
  }
}

function splitPrefixes(value) {
  return value
    .split(",")
    .map((item) => item.trim().replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
}

/**
 * The site path a note is published at comes only from its `permalink`, never from where the
 * note sits in the vault, so publishing reveals nothing of the vault's layout. A note without a
 * usable permalink is refused (left unpublished, with a warning) rather than published at a
 * guessed path. With `permalinkPrefixes`, the permalink's first folder must be one of them: that
 * folder is the part of the site the note belongs to (D-103).
 */
// The site's home page: a note with this permalink replaces Quartz's default home page, whatever
// the permalink prefixes (D-103).
export const HOME_PAGE_PERMALINK = "index"
// Where every link to an unpublished note leads: a path no page is ever published at, so the link
// leads nowhere without showing where the note sits in the vault (D-104).
export const UNPUBLISHED_LINK_PATH = "not-published"

// Whether an address a note asks for is, or sits under, the path links to unpublished notes lead
// to, in any spelling Quartz turns into that path.
function isUnpublishedLinkPath(address) {
  const first = address.trim().replace(/^\/+/, "").split("/", 1)[0]
  return (
    foldPath(first)
      .replace(/\.(?:md|html)$/, "")
      .replace(/\s+/g, "-") === UNPUBLISHED_LINK_PATH
  )
}

export function checkPermalink(value, permalinkPrefixes = []) {
  if (value === undefined || value === null || value === "") {
    return { reason: "no permalink" }
  }
  if (typeof value !== "string") {
    return { reason: "permalink is not text" }
  }

  const permalink = value
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.(?:md|html)$/i, "")
  const segments = permalink.split("/")
  if (
    permalink === "" ||
    permalink.includes("\\") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return { reason: `permalink "${value}" is not a plain relative path` }
  }

  if (isUnpublishedLinkPath(permalink)) {
    return { reason: `permalink "${value}" is where links to unpublished notes lead` }
  }
  if (foldPath(permalink) === HOME_PAGE_PERMALINK) {
    return { permalink: HOME_PAGE_PERMALINK }
  }
  if (permalinkPrefixes.length > 0) {
    const prefixes = permalinkPrefixes.map(foldPath)
    if (segments.length < 2 || !prefixes.includes(foldPath(segments[0]))) {
      return {
        reason: `permalink "${value}" must start with one of ${permalinkPrefixes
          .map((prefix) => `${prefix}/`)
          .join(", ")} followed by a page name`,
      }
    }
  }

  return { permalink }
}

export function readPermalinkPrefixes(value) {
  return value ? splitPrefixes(value) : []
}

function addFrontmatterReferences(references, data) {
  for (const field of FRONTMATTER_ASSET_FIELDS) {
    const value = data[field]
    const values = Array.isArray(value) ? value : [value]
    values.forEach((target, position) => {
      if (typeof target === "string" && target.trim() !== "") {
        references.push({
          target,
          embed: true,
          syntax: "frontmatter",
          field,
          position: Array.isArray(value) ? position : null,
        })
      }
    })
  }
}

// Each body reference keeps where it sits in the body (`start`, `end`), so the published copy
// can point it at the page or attachment's site path instead of its vault path.
function extractReferences(body, data) {
  const references = []
  const codeRanges = []
  const tree = unified().use(remarkParse).parse(body)

  visit(tree, (node) => {
    if ((node.type === "link" || node.type === "image") && typeof node.url === "string") {
      references.push({
        target: node.url,
        embed: node.type === "image",
        syntax: "markdown",
        start: node.position.start.offset,
        end: node.position.end.offset,
      })
    }
    // Double brackets in a code sample are code, such as a shell test or a diagram's node.
    if (node.type === "code" || node.type === "inlineCode") {
      codeRanges.push([node.position.start.offset, node.position.end.offset])
    }
  })
  const inCode = (offset) => codeRanges.some(([start, end]) => offset >= start && offset < end)

  for (const match of body.matchAll(WIKILINK_PATTERN)) {
    if (inCode(match.index)) {
      continue
    }
    references.push({
      target: match[2].split(WIKILINK_LABEL_SEPARATOR, 1)[0],
      embed: match[1] === "!",
      syntax: "wikilink",
      start: match.index,
      end: match.index + match[0].length,
    })
  }

  for (const match of body.matchAll(HTML_REFERENCE_PATTERN)) {
    const start = match.index + match[0].indexOf(match[1], match[0].indexOf("="))
    references.push({
      target: match[1],
      embed: true,
      syntax: "html",
      start,
      end: start + match[1].length,
    })
  }

  addFrontmatterReferences(references, data)
  return references
}

function fragmentOf(rawTarget) {
  const index = rawTarget.indexOf("#")
  return index >= 0 ? rawTarget.slice(index) : ""
}

// The name a link shows when it has no label of its own: the note's name without its folders,
// which Obsidian would show as written and the site must not (D-103).
function nameOf(target) {
  const fragment = fragmentOf(target)
  const file = fragment ? target.slice(0, -fragment.length) : target
  return `${path.posix.basename(file.replaceAll("\\", "/")).replace(/\.md$/i, "")}${fragment}`
}

function splitWikilink(original) {
  const embed = original.startsWith("!") ? "!" : ""
  const inner = original.slice(embed.length + 2, -2)
  const separator = inner.match(WIKILINK_LABEL_SEPARATOR)
  return {
    embed,
    target: separator ? inner.slice(0, separator.index) : inner,
    // An empty label shows nothing, so it counts as none.
    label: (separator && inner.slice(separator.index + separator[0].length).trim()) || null,
    separator: separator?.[0] ?? null,
  }
}

function rewriteWikilink(original, sitePath, isNote, inTable) {
  const { embed, target, label, separator } = splitWikilink(original)
  // A note link keeps the text the reader saw in the vault, short of the note's folders; an
  // attachment keeps its size option.
  const shown = label ?? (isNote && !embed ? nameOf(target) : null)
  const written = separator ?? (inTable ? "\\|" : "|")
  return `${embed}[[${sitePath}${fragmentOf(target)}${shown === null ? "" : `${written}${shown}`}]]`
}

/**
 * A link that leads nowhere, for a note that isn't published or doesn't exist: an inline link to
 * the root-relative UNPUBLISHED_LINK_PATH, which Quartz resolves to that exact path, where a
 * wikilink could be matched to a page of the same name elsewhere on the site.
 */
function deadLink(label, inTable) {
  const escaped = label.replace(/[\\[\]]/g, "\\$&")
  return `[${inTable ? escaped.replace(/(?<!\\)\|/g, "\\|") : escaped}](/${UNPUBLISHED_LINK_PATH})`
}

function rewriteMarkdownLink(original, sitePath, note, keepFragment) {
  if (!original.endsWith(")")) {
    throw new Error(
      `${note}: reference-style Markdown link "${original}" can't be pointed at its published path; write it as an inline link or a wikilink`,
    )
  }
  const open = original.lastIndexOf("](")
  const inside = original.slice(open + 2, -1)
  const leading = inside.match(/^\s*/)[0]
  const rest = inside.slice(leading.length)
  const destination = rest.startsWith("<")
    ? rest.slice(0, rest.indexOf(">") + 1)
    : rest.split(/\s/, 1)[0]
  const bare = destination.startsWith("<") ? destination.slice(1, -1) : destination
  const replacement = `/${sitePath}${keepFragment ? fragmentOf(bare) : ""}`
  const formatted = /[\s()<>]/.test(replacement) ? `<${replacement}>` : replacement
  return `${original.slice(0, open + 2)}${leading}${formatted}${rest.slice(destination.length)})`
}

/**
 * Builds the text of a note's published copy: the same note, with every reference to a
 * published page or attachment pointed at its site path. A link to an unpublished note is
 * pointed at one fixed path where nothing is published, without the note's heading: the reader
 * sees a link that leads nowhere, an honest sign of a publishing mistake rather than a gap
 * covered up, and nothing of where the note sits in the vault (D-104).
 */
function rewriteNote(note, rewrites) {
  let body = note.body
  // From the end of the note backwards, so that a replacement doesn't move the ones still to do.
  // One reference can sit inside another, such as a picture that is itself a link: the inner one
  // is replaced first, and the outer one's end moves by as much.
  const bodyRewrites = rewrites
    .filter(({ reference }) => reference.start !== undefined)
    .map((rewrite) => ({ ...rewrite, start: rewrite.reference.start, end: rewrite.reference.end }))
    .sort((left, right) => right.start - left.start)
  for (const [position, rewrite] of bodyRewrites.entries()) {
    const { sitePath, isNote, leadsNowhere } = rewrite
    const reference = { ...rewrite.reference, start: rewrite.start, end: rewrite.end }
    const original = body.slice(reference.start, reference.end)
    // A bare `|` elsewhere on the line, outside other wikilinks, means a table row, where a link's
    // own `|` must be escaped.
    const lineStart = body.lastIndexOf("\n", reference.start - 1) + 1
    const lineEnd = body.indexOf("\n", reference.end)
    const aroundLink =
      body.slice(lineStart, reference.start) +
      body.slice(reference.end, lineEnd === -1 ? body.length : lineEnd)
    const inTable = /(?<!\\)\|/.test(aroundLink.replace(/\[\[[^\]]*\]\]/g, ""))
    let replacement
    if (reference.syntax === "wikilink" && leadsNowhere) {
      const { target, label } = splitWikilink(original)
      replacement = deadLink(label ?? nameOf(target).split("#", 1)[0], inTable)
    } else if (reference.syntax === "wikilink") {
      replacement = rewriteWikilink(original, sitePath, isNote, inTable)
    } else if (reference.syntax === "markdown") {
      replacement = rewriteMarkdownLink(original, sitePath, note.relativePath, !leadsNowhere)
    } else {
      replacement = encodeURI(`/${sitePath}`)
    }
    body = body.slice(0, reference.start) + replacement + body.slice(reference.end)
    for (const outer of bodyRewrites.slice(position + 1)) {
      if (outer.end >= reference.end) {
        outer.end += replacement.length - original.length
      }
    }
  }

  const frontmatterRewrites = rewrites.filter(({ reference }) => reference.syntax === "frontmatter")
  if (note.frontmatterYaml === null) {
    return body
  }
  if (frontmatterRewrites.length === 0) {
    return note.source.slice(0, note.source.length - note.body.length) + body
  }

  const document = parseDocument(note.frontmatterYaml)
  for (const { reference, sitePath } of frontmatterRewrites) {
    const pathInDocument =
      reference.position === null ? [reference.field] : [reference.field, reference.position]
    document.setIn(pathInDocument, sitePath)
  }
  return `---\n${document.toString()}---\n${body}`
}

function cleanReferenceTarget(rawTarget) {
  let target = rawTarget.trim()
  if (target.startsWith("![[") && target.endsWith("]]")) {
    target = target.slice(3, -2).split(WIKILINK_LABEL_SEPARATOR, 1)[0]
  } else if (target.startsWith("[[") && target.endsWith("]]")) {
    target = target.slice(2, -2).split(WIKILINK_LABEL_SEPARATOR, 1)[0]
  }
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1)
  }

  if (target === "" || target.startsWith("#") || isExternalReference(target)) {
    return null
  }

  const fragmentIndex = target.indexOf("#")
  if (fragmentIndex >= 0) {
    target = target.slice(0, fragmentIndex)
  }

  const queryIndex = target.indexOf("?")
  if (queryIndex >= 0) {
    target = target.slice(0, queryIndex)
  }

  try {
    target = decodeURIComponent(target)
  } catch {
    // Keep the literal path. Resolution will fail closed for required assets.
  }

  return target.replaceAll("\\", "/").trim()
}

function createVaultIndex(files) {
  const byPath = new Map()
  const byBasename = new Map()

  for (const file of files) {
    byPath.set(foldPath(file.relativePath), file)
    const basename = foldPath(path.posix.basename(file.relativePath))
    const matches = byBasename.get(basename) ?? []
    matches.push(file)
    byBasename.set(basename, matches)
  }

  return { byPath, byBasename }
}

function candidatePaths(target, sourceRelativePath) {
  const sourceDirectory = path.posix.dirname(sourceRelativePath)
  const withoutLeadingSlash = target.replace(/^\/+/, "")
  const rawCandidates = target.startsWith("/")
    ? [withoutLeadingSlash]
    : [path.posix.join(sourceDirectory, target), withoutLeadingSlash]
  const candidates = []

  for (const candidate of rawCandidates) {
    const normalized = path.posix.normalize(candidate)
    if (normalized === ".." || normalized.startsWith("../")) {
      continue
    }
    candidates.push(normalized)
    if (path.posix.extname(normalized) === "") {
      candidates.push(`${normalized}.md`)
    }
  }

  return [...new Set(candidates)]
}

function resolveReference(reference, sourceRelativePath, index) {
  const target = cleanReferenceTarget(reference.target)
  if (!target) {
    return { target: null, file: null }
  }

  for (const candidate of candidatePaths(target, sourceRelativePath)) {
    const match = index.byPath.get(foldPath(candidate))
    if (match) {
      return { target, file: match }
    }
  }

  // As in Obsidian, a name or the end of a path is enough: `Plan` or `Project/Plan` for
  // `Areas/Project/Plan.md`.
  const endings = [path.posix.normalize(target).replace(/^\/+/, "")]
  if (path.posix.extname(target) === "") {
    endings.push(`${endings[0]}.md`)
  }

  const basenameMatches = new Map()
  for (const ending of endings) {
    for (const match of index.byBasename.get(foldPath(path.posix.basename(ending))) ?? []) {
      if (`/${foldPath(match.relativePath)}`.endsWith(`/${foldPath(ending)}`)) {
        basenameMatches.set(match.relativePath, match)
      }
    }
  }

  if (basenameMatches.size > 1) {
    throw new Error(
      `${sourceRelativePath}: ambiguous reference "${target}" matches ${[
        ...basenameMatches.keys(),
      ].join(", ")}`,
    )
  }

  return { target, file: basenameMatches.values().next().value ?? null }
}

function looksLikeAttachment(target) {
  return target !== null && path.posix.extname(target) !== ""
}

function publicationDigest(files) {
  const hash = createHash("sha256")
  for (const file of files) {
    hash.update(file.publishedPath)
    hash.update("\0")
    hash.update(file.digest)
    hash.update("\0")
    hash.update(file.content === undefined ? String(file.size) : hashBuffer(file.content))
    hash.update("\0")
  }
  return hash.digest("hex")
}

function attachmentSitePath(relativePath) {
  return `${ATTACHMENTS_FOLDER}/${path.posix.basename(relativePath)}`
}

export async function createPublicationPlan({
  vaultRoot,
  ignoredDirectoryNames = DEFAULT_IGNORED_DIRECTORIES,
  permalinkPrefixes = [],
}) {
  const resolvedVaultRoot = path.resolve(vaultRoot)
  const rootInfo = await stat(resolvedVaultRoot)
  if (!rootInfo.isDirectory()) {
    throw new Error(`Vault root is not a directory: ${resolvedVaultRoot}`)
  }

  const sourceFiles = await walkVault(resolvedVaultRoot, ignoredDirectoryNames)
  const index = createVaultIndex(sourceFiles)
  const notes = new Map()
  const warnings = []

  for (const file of sourceFiles.filter((candidate) => isMarkdown(candidate.relativePath))) {
    const buffer = await readFile(file.sourcePath)
    const source = buffer.toString("utf8")
    const parsed = parseFrontmatter(file.relativePath, source)
    if (parsed.warning) {
      warnings.push(parsed.warning)
    }

    let sitePath = null
    if (parsed.data.publish === true && parsed.data.draft !== true) {
      const checked = checkPermalink(parsed.data.permalink, permalinkPrefixes)
      // Quartz publishes a redirect page at each alias.
      const aliases = [parsed.data.aliases ?? [], parsed.data.alias ?? []].flat()
      if (aliases.some((alias) => typeof alias === "string" && isUnpublishedLinkPath(alias))) {
        checked.reason = `an alias is where links to unpublished notes lead`
      }
      if (checked.reason) {
        warnings.push(`${file.relativePath}: marked publish but not published: ${checked.reason}`)
      } else {
        sitePath = checked.permalink
      }
    }

    notes.set(file.relativePath, {
      ...file,
      ...parsed,
      source,
      size: buffer.byteLength,
      digest: hashBuffer(buffer),
      sitePath,
    })
  }

  const selectedNotes = [...notes.values()].filter((note) => note.sitePath !== null)
  const selectedFiles = new Map()

  // What a link may name on the site without naming a vault file: a published page by its
  // permalink, a folder of the site, or a tag page.
  const siteAddresses = new Set(["", ".", HOME_PAGE_PERMALINK, "tags"])
  for (const note of selectedNotes) {
    // A published page also answers at each of its aliases, where Quartz puts a redirect.
    const aliases = [note.data.aliases ?? [], note.data.alias ?? []].flat()
    for (const address of [
      note.sitePath,
      ...aliases.filter((alias) => typeof alias === "string"),
    ]) {
      const segments = foldPath(address)
        .replace(/^\/+|\/+$/g, "")
        .split("/")
      segments.forEach((_, count) => siteAddresses.add(segments.slice(0, count + 1).join("/")))
    }
  }
  const isSiteAddress = (target) => {
    const address = foldPath(target).replace(/^\/+|\/+$/g, "")
    return siteAddresses.has(address) || address.startsWith("tags/")
  }

  for (const note of selectedNotes) {
    const rewrites = []
    for (const reference of extractReferences(note.body, note.data)) {
      const resolved = resolveReference(reference, note.relativePath, index)
      if (!resolved.target) {
        continue
      }

      if (!resolved.file) {
        if (reference.embed || looksLikeAttachment(resolved.target)) {
          throw new Error(
            `${note.relativePath}: required local reference "${resolved.target}" could not be resolved`,
          )
        }
        if (isSiteAddress(resolved.target)) {
          continue
        }
        // It may name a note that was moved or deleted, folders included, so it goes out as a
        // link that leads nowhere, like a link to an unpublished note (D-104).
        warnings.push(`${note.relativePath}: unresolved note link "${resolved.target}"`)
        rewrites.push({
          reference,
          sitePath: UNPUBLISHED_LINK_PATH,
          isNote: true,
          leadsNowhere: true,
        })
        continue
      }

      if (isMarkdown(resolved.file.relativePath)) {
        const linked = notes.get(resolved.file.relativePath)
        if (linked.sitePath === null) {
          if (reference.embed) {
            throw new Error(
              `${note.relativePath}: transcludes unpublished Markdown note "${resolved.file.relativePath}"`,
            )
          }
          warnings.push(
            `${note.relativePath}: links to unpublished note "${resolved.file.relativePath}"`,
          )
          rewrites.push({
            reference,
            sitePath: UNPUBLISHED_LINK_PATH,
            isNote: true,
            leadsNowhere: true,
          })
          continue
        }
        rewrites.push({ reference, sitePath: linked.sitePath, isNote: true })
        continue
      }

      const sitePath = attachmentSitePath(resolved.file.relativePath)
      rewrites.push({ reference, sitePath, isNote: false })
      if (!selectedFiles.has(resolved.file.relativePath)) {
        const fileInfo = await stat(resolved.file.sourcePath)
        selectedFiles.set(resolved.file.relativePath, {
          relativePath: resolved.file.relativePath,
          publishedPath: sitePath,
          sourcePath: resolved.file.sourcePath,
          size: fileInfo.size,
          digest: await hashFile(resolved.file.sourcePath),
        })
      }
    }

    selectedFiles.set(note.relativePath, {
      relativePath: note.relativePath,
      publishedPath: `${note.sitePath}.md`,
      sourcePath: note.sourcePath,
      size: note.size,
      digest: note.digest,
      content: Buffer.from(rewriteNote(note, rewrites), "utf8"),
    })
  }

  const files = [...selectedFiles.values()].sort((left, right) =>
    left.publishedPath.localeCompare(right.publishedPath, "en"),
  )

  // Two vault files landing on the same site path would silently hide one of them (D-103).
  const byPublishedPath = new Map()
  for (const file of files) {
    const key = foldPath(file.publishedPath)
    const other = byPublishedPath.get(key)
    if (other) {
      throw new Error(
        `"${other.relativePath}" and "${file.relativePath}" would both be published at ${file.publishedPath}`,
      )
    }
    byPublishedPath.set(key, file)
  }

  return {
    vaultRoot: resolvedVaultRoot,
    files,
    // A note that links twice to the same unpublished note warns once.
    warnings: [...new Set(warnings)],
    digest: publicationDigest(files),
  }
}

export async function materializePublication({ plan, baseContentRoot, destinationRoot }) {
  const resolvedDestination = path.resolve(destinationRoot)
  await mkdir(resolvedDestination)

  if (baseContentRoot) {
    const resolvedBase = path.resolve(baseContentRoot)
    await cp(resolvedBase, resolvedDestination, { recursive: true, force: false })
  }

  for (const file of plan.files) {
    const target = path.resolve(resolvedDestination, ...file.publishedPath.split("/"))
    if (!isInsideRoot(resolvedDestination, target)) {
      throw new Error(`Refusing to write outside publication root: ${file.publishedPath}`)
    }
    const existing = await lstat(target).catch((error) => {
      if (error.code === "ENOENT") {
        return null
      }
      throw error
    })
    if (existing && file.publishedPath === `${HOME_PAGE_PERMALINK}.md`) {
      // The vault's home page replaces the default one.
      await rm(target)
    } else if (existing) {
      throw new Error(
        `${file.relativePath}: ${file.publishedPath} is already taken by the base content`,
      )
    }

    await mkdir(path.dirname(target), { recursive: true })
    if (file.content === undefined) {
      await copyFile(file.sourcePath, target)
      if ((await hashFile(target)) !== file.digest) {
        throw new Error(`${file.relativePath}: source changed while creating publication snapshot`)
      }
    } else {
      if ((await hashFile(file.sourcePath)) !== file.digest) {
        throw new Error(`${file.relativePath}: source changed while creating publication snapshot`)
      }
      await writeFile(target, file.content)
    }

    const sourceInfo = await lstat(file.sourcePath)
    await utimes(target, sourceInfo.atime, sourceInfo.mtime)
  }
}
