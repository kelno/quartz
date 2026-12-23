import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"

// A visitor's browser contacts only the site itself (D-108). This looks through a built site for
// addresses on other hosts that a page could load from: in the tags that load something, and
// anywhere in scripts and stylesheets, since a script can build a tag at run time. A link a
// visitor clicks (`<a href>`) is not a load.

// Addresses that are in the built files without ever being loaded, each with the reason.
const NEVER_LOADED = [
  // XML namespace names, which a browser doesn't fetch.
  "http://www.w3.org/",
  // The diagram renderer is served from the site; its script falls back to this address only if
  // the site's copy fails to load, and no setting removes that (D-108).
  "https://cdn.jsdelivr.net/npm/pele@",
]

// Files Quartz always writes that no page loads: the comments plugin's themes, which only its
// own frame would fetch, and the plugin is off by default.
const NEVER_LOADED_FILES = [/^static\/giscus\//]

const LOADING_TAG = /<(link|script|img|iframe|video|audio|source|track|embed|object)\b[^>]*>/gi
const LOADING_ATTRIBUTE =
  /\s(?:src|href|poster|data|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
// `rel` values of a <link> that only names an address, for search engines or feed readers.
const NAMING_LINK = /\srel\s*=\s*["']?(?:canonical|alternate)\b/i
const INLINE_CODE = /<(script|style)\b[^>]*>([\s\S]*?)<\/\1>/gi
const ADDRESS = /https?:\/\/[^\s"'`<>\\)]+/g
const CSS_PROTOCOL_RELATIVE = /url\(\s*["']?(\/\/[^\s"')]+)/g

function isOutside(address) {
  return /^(?:https?:)?\/\//i.test(address)
}

// NEVER_LOADED holds for an address a script or a stylesheet carries, never for a tag's own.
function addressesInCode(text) {
  return [
    ...[...text.matchAll(ADDRESS)].map((match) => match[0]),
    ...[...text.matchAll(CSS_PROTOCOL_RELATIVE)].map((match) => match[1]),
  ].filter((address) => isOutside(address) && !NEVER_LOADED.some((ok) => address.startsWith(ok)))
}

function addressesInPage(html) {
  const found = []
  const inline = []
  for (const [tag] of html.matchAll(LOADING_TAG)) {
    if (/^<link\b/i.test(tag) && NAMING_LINK.test(tag)) {
      continue
    }
    for (const match of tag.matchAll(LOADING_ATTRIBUTE)) {
      const value = match[1] ?? match[2] ?? match[3]
      // `srcset` lists several addresses, each with a size.
      found.push(...value.split(",").map((part) => part.trim().split(/\s+/, 1)[0]))
    }
  }
  for (const match of html.matchAll(INLINE_CODE)) {
    inline.push(...addressesInCode(match[2]))
  }
  return [...found.filter(isOutside), ...inline]
}

async function* filesUnder(root, relative = "") {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true })
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, "en"))) {
    const entryPath = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      yield* filesUnder(root, entryPath)
    } else {
      yield entryPath
    }
  }
}

/**
 * Lists what a built site could load from another host, as `{ file, address }`, and how many
 * files it read, so that a caller can tell a clean site from a folder it found nothing in.
 */
export async function findOutsideLoads(siteRoot) {
  const loads = []
  let filesRead = 0
  for await (const file of filesUnder(siteRoot)) {
    const extension = path.extname(file).toLowerCase()
    if (
      ![".html", ".js", ".mjs", ".css"].includes(extension) ||
      NEVER_LOADED_FILES.some((pattern) => pattern.test(file))
    ) {
      continue
    }
    const text = await readFile(path.join(siteRoot, file), "utf8")
    filesRead += 1
    const addresses = extension === ".html" ? addressesInPage(text) : addressesInCode(text)
    for (const address of new Set(addresses)) {
      loads.push({ file, address })
    }
  }
  return { loads, filesRead }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const siteRoot = process.argv[2]
  if (!siteRoot) {
    console.error("usage: node scripts/publisher/outside-loads.mjs <built site folder>")
    process.exit(2)
  }
  const { loads, filesRead } = await findOutsideLoads(siteRoot)
  if (filesRead === 0) {
    console.error(`${siteRoot}: no page, script or stylesheet to check`)
    process.exit(2)
  }
  for (const { file, address } of loads) {
    console.error(`${file}: loads from another host: ${address}`)
  }
  if (loads.length > 0) {
    console.error(
      "A visitor's browser must contact only the site itself (D-108). If an address is never " +
        "loaded, add it to NEVER_LOADED in scripts/publisher/outside-loads.mjs with the reason.",
    )
    process.exit(1)
  }
  console.log(`${siteRoot}: ${filesRead} file(s) checked, nothing loads from another host`)
}
