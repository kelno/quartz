import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

import { parse as parseYaml, stringify as stringifyYaml } from "yaml"

// Quartz reads its configuration from this one file.
export const SITE_CONFIG_FILE = "quartz.config.yaml"
const DEFAULT_CONFIG_FILE = "quartz.config.default.yaml"
// What this fork changes in Quartz's defaults, for every site it builds (D-110).
export const FORK_DEFAULTS_FILE = path.join("scripts", "publisher", "fork-defaults.yaml")
// Where the publisher puts the copies of the layers that Quartz reads, in its scratch folder.
export const CHECKED_LAYERS_DIRECTORY = path.join(".publisher-work", "site-layers")

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Reads a layer file and checks it before Quartz gets it, for the cases Quartz handles in a way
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
  if (data === null || data === undefined) {
    return text
  }
  if (!isPlainObject(data)) {
    throw new Error(`${filePath}: a configuration layer must be a map`)
  }
  if ("extends" in data) {
    // Quartz would follow it to files the publisher hasn't checked.
    throw new Error(`${filePath}: a configuration layer can't have "extends"`)
  }
  const plugins = data.plugins ?? []
  if (!Array.isArray(plugins)) {
    throw new Error(`${filePath}: plugins must be a list`)
  }
  for (const entry of plugins) {
    if (!isPlainObject(entry) || entry.source === undefined) {
      throw new Error(`${filePath}: each entry of plugins needs a source`)
    }
    const source = JSON.stringify(entry.source)
    if (!installedPlugins.has(source)) {
      throw new Error(
        `${filePath}: plugin ${source} is not in ${DEFAULT_CONFIG_FILE}, so the image doesn't have it`,
      )
    }
  }
  return text
}

/**
 * Prepares the site's quartz.config.yaml: a file that only lists, under Quartz's `extends`, the
 * configurations Quartz merges in order, each overriding the one before: Quartz's defaults, the
 * fork's own, then each layer (D-107). A layer file that doesn't exist is left out. Quartz is
 * given a copy of each layer, holding the text that was checked, so a layer saved again while a
 * build runs can't put an unchecked file in front of Quartz. Returns the configuration's text,
 * the copies to write (their paths are relative to the project) and a digest of both.
 */
export async function assembleSiteConfig({ projectRoot, layerPaths }) {
  // Plugins are installed when the image is built, from the default configuration's list.
  const defaults = parseYaml(await readFile(path.join(projectRoot, DEFAULT_CONFIG_FILE), "utf8"))
  const installedPlugins = new Set(defaults.plugins.map((entry) => JSON.stringify(entry.source)))

  const digest = createHash("sha256")
  const layers = []
  for (const [index, layerPath] of layerPaths.entries()) {
    const layerText = await readLayer(layerPath, installedPlugins)
    if (layerText !== null) {
      // Named after the layer, since an error of Quartz's own names the copy. Always .yaml, which
      // reads JSON too: Quartz picks its parser from the extension.
      const file = path.join(
        CHECKED_LAYERS_DIRECTORY,
        `${index + 1}-${path.basename(layerPath)}.yaml`,
      )
      layers.push({ file, text: layerText })
      digest.update(layerText).update("\0")
    }
  }
  const text =
    `# Written by the publisher before each build, from ${[FORK_DEFAULTS_FILE, ...layerPaths].join(", ")}.\n` +
    `# Change those files, not this one.\n` +
    stringifyYaml(
      {
        extends: [
          "default",
          path.join(projectRoot, FORK_DEFAULTS_FILE),
          ...layers.map((layer) => path.join(projectRoot, layer.file)),
        ],
      },
      { lineWidth: 0 },
    )
  return { text, layers, digest: digest.update(text).digest("hex") }
}
