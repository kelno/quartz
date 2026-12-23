import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { parse as parseYaml } from "yaml"

import { assembleSiteConfig, CHECKED_LAYERS_DIRECTORY, FORK_DEFAULTS_FILE } from "./site-config.mjs"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

// A project folder holding only what assembling reads: Quartz's defaults, here with one plugin.
async function temporaryProject(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "publisher-config-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    path.join(root, "quartz.config.default.yaml"),
    'plugins:\n  - source: "one"\n    enabled: true\n',
  )
  return root
}

test("the written configuration extends Quartz's defaults, the fork's, then a copy of each layer that exists", async (t) => {
  const root = await temporaryProject(t)
  // JSON is YAML: a deployment may generate its layer as JSON.
  const site = JSON.stringify({ configuration: {} })
  await writeFile(path.join(root, "site.json"), site)
  await writeFile(path.join(root, "empty.yaml"), "# nothing yet\n")

  const { text, layers } = await assembleSiteConfig({
    projectRoot: root,
    layerPaths: [
      path.join(root, "site.json"),
      path.join(root, "absent.yaml"),
      path.join(root, "empty.yaml"),
    ],
  })
  assert.deepEqual(layers, [
    { file: path.join(CHECKED_LAYERS_DIRECTORY, "1-site.json.yaml"), text: site },
    { file: path.join(CHECKED_LAYERS_DIRECTORY, "3-empty.yaml.yaml"), text: "# nothing yet\n" },
  ])
  assert.deepEqual(parseYaml(text), {
    extends: [
      "default",
      path.join(root, FORK_DEFAULTS_FILE),
      path.join(root, CHECKED_LAYERS_DIRECTORY, "1-site.json.yaml"),
      path.join(root, CHECKED_LAYERS_DIRECTORY, "3-empty.yaml.yaml"),
    ],
  })
  assert.match(text, /^# Written by the publisher/)
})

test("the digest follows a layer's content, and a layer appearing", async (t) => {
  const root = await temporaryProject(t)
  const layer = path.join(root, "local.yaml")
  const digest = async () =>
    (await assembleSiteConfig({ projectRoot: root, layerPaths: [layer] })).digest

  const absent = await digest()
  await writeFile(layer, "configuration:\n  pageTitle: One\n")
  const first = await digest()
  assert.equal(await digest(), first)
  await writeFile(layer, "configuration:\n  pageTitle: Two\n")
  const second = await digest()

  assert.equal(new Set([absent, first, second]).size, 3)
})

test("an invalid layer is reported by its position, never by its text", async (t) => {
  const root = await temporaryProject(t)
  await writeFile(path.join(root, "local.yaml"), "configuration:\n  pageTitle: secret: words\n")
  await writeFile(path.join(root, "list.yaml"), "- not\n- a map\n")

  await assert.rejects(
    assembleSiteConfig({ projectRoot: root, layerPaths: [path.join(root, "local.yaml")] }),
    (error) =>
      /local\.yaml: invalid YAML at line 2/.test(error.message) && !/secret/.test(error.message),
  )
  await assert.rejects(
    assembleSiteConfig({ projectRoot: root, layerPaths: [path.join(root, "list.yaml")] }),
    /list\.yaml: a configuration layer must be a map/,
  )
})

test("a layer can change a plugin of the defaults, and is refused one they don't list", async (t) => {
  const root = await temporaryProject(t)
  const layer = path.join(root, "local.yaml")

  await writeFile(layer, 'plugins:\n  - source: "one"\n    enabled: false\n')
  await assembleSiteConfig({ projectRoot: root, layerPaths: [layer] })

  await writeFile(layer, 'plugins:\n  - source: "three"\n    enabled: true\n')
  await assert.rejects(
    assembleSiteConfig({ projectRoot: root, layerPaths: [layer] }),
    /local\.yaml: plugin "three" is not in quartz\.config\.default\.yaml/,
  )

  await writeFile(layer, "plugins:\n  - enabled: true\n")
  await assert.rejects(
    assembleSiteConfig({ projectRoot: root, layerPaths: [layer] }),
    /local\.yaml: each entry of plugins needs a source/,
  )

  await writeFile(layer, "plugins: some text\n")
  await assert.rejects(
    assembleSiteConfig({ projectRoot: root, layerPaths: [layer] }),
    (error) =>
      /local\.yaml: plugins must be a list/.test(error.message) && !/some text/.test(error.message),
  )
})

test("a layer with its own extends is refused, since Quartz would read files nothing checked", async (t) => {
  const root = await temporaryProject(t)
  const layer = path.join(root, "local.yaml")
  await writeFile(layer, "extends: ./extra.yaml\n")

  await assert.rejects(
    assembleSiteConfig({ projectRoot: root, layerPaths: [layer] }),
    /local\.yaml: a configuration layer can't have "extends"/,
  )
})

// The fork's defaults only hold while each entry still names something Quartz's defaults have:
// an option upstream renames, or a plugin it drops, would otherwise leave an entry that silently
// does nothing, or adds a plugin the image doesn't have.
test("every entry of the fork's defaults overrides something in Quartz's defaults", async () => {
  const read = async (file) => parseYaml(await readFile(path.join(repositoryRoot, file), "utf8"))
  const defaults = await read("quartz.config.default.yaml")
  const fork = await read(FORK_DEFAULTS_FILE)

  const { plugins = [], ...maps } = fork
  const missing = []
  const walk = (overlay, base, trail) => {
    for (const [key, value] of Object.entries(overlay)) {
      const here = [...trail, key]
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        walk(value, base?.[key] ?? {}, here)
      } else if (base?.[key] === undefined) {
        missing.push(here.join("."))
      }
    }
  }
  walk(maps, defaults, [])
  for (const plugin of plugins) {
    if (!defaults.plugins.some((entry) => entry.source === plugin.source)) {
      missing.push(`plugins: ${plugin.source}`)
    }
  }
  assert.deepEqual(missing, [])
})
