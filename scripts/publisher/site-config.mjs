import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

import { parse as parseYaml, stringify as stringifyYaml } from "yaml"

// Quartz reads its configuration from this one file.
export const SITE_CONFIG_FILE = "quartz.config.yaml"
const DEFAULT_CONFIG_FILE = "quartz.config.default.yaml"
// What this fork changes in Quartz's defaults, for every site it builds (D-110).
export const FORK_DEFAULTS_FILE = path.join("scripts", "publisher", "fork-defaults.yaml")

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Reads a layer file to check it before Quartz does, for the two cases Quartz handles in a way
 * the publisher can't accept: its error for a file it can't parse quotes the lines it failed on,
 * which must not reach the logs (D-106), and a plugin the image doesn't have is looked for on the
 * network, then left out of a site that is published all the same (D-107). Returns the file's
 * text, or null when the file doesn't exist.
 */
async function readLayer(filePath, installedPlugins) {
  let text
  try {
    text = await readFile(filePath, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") {
      return null
    }
    throw error
  }
  let data
  try {
    data = parseYaml(text)
  } catch (error) {
    // Only the position: the parser's message would copy lines of the file into the logs (D-106).
    const position = error.linePos?.[0]
    const where = position ? ` at line ${position.line}, column ${position.col}` : ""
    throw new Error(`${filePath}: invalid YAML${where}`)
  }
  if (data !== null && data !== undefined && !isPlainObject(data)) {
    throw new Error(`${filePath}: a configuration layer must be a map`)
  }
  for (const entry of Array.isArray(data?.plugins) ? data.plugins : []) {
    const source = JSON.stringify(entry?.source)
    if (!installedPlugins.has(source)) {
      throw new Error(
        `${filePath}: plugin ${source} is not in ${DEFAULT_CONFIG_FILE}, so the image doesn't have it`,
      )
    }
  }
  return text
}

/**
 * Builds the site's quartz.config.yaml: a file that only lists, under Quartz's `extends`, the
 * configurations Quartz merges in order, each overriding the one before: Quartz's defaults, the
 * fork's own, then each layer file (D-107). A layer file that doesn't exist is left out. Returns
 * the text to write and a digest that changes whenever the text or a layer's content does, since
 * the text alone names the layers without holding what they say.
 */
export async function assembleSiteConfig({ projectRoot, layerPaths }) {
  // Plugins are installed when the image is built, from the default configuration's list.
  const defaults = parseYaml(await readFile(path.join(projectRoot, DEFAULT_CONFIG_FILE), "utf8"))
  const installedPlugins = new Set(defaults.plugins.map((entry) => JSON.stringify(entry.source)))

  const digest = createHash("sha256")
  const present = []
  for (const layerPath of layerPaths) {
    const text = await readLayer(layerPath, installedPlugins)
    if (text !== null) {
      present.push(layerPath)
      digest.update(layerPath).update("\0").update(text).update("\0")
    }
  }
  const text =
    `# Written by the publisher before each build. Change the files it lists, not this one.\n` +
    stringifyYaml(
      { extends: ["default", path.join(projectRoot, FORK_DEFAULTS_FILE), ...present] },
      { lineWidth: 0 },
    )
  return { text, digest: digest.update(text).digest("hex") }
}
