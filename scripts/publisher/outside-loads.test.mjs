import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { findOutsideLoads } from "./outside-loads.mjs"

async function site(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "publisher-loads-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), text)
  }
  return root
}

test("a site that loads only its own files is clean", async (t) => {
  const root = await site(t, {
    "index.html":
      '<link rel="canonical" href="https://example.org/"/>' +
      '<link rel="alternate" type="application/rss+xml" href="https://example.org/index.xml"/>' +
      '<link rel="stylesheet" href="./index.css"/><script src="./postscript.js"></script>' +
      '<a href="https://elsewhere.example/">a link a visitor may click</a>' +
      '<img src="./attachments/photo.png" srcset="./a.png 1x, ./b.png 2x"/>',
    "postscript.js":
      'const svg = "http://www.w3.org/2000/svg"; const fallback = "https://cdn.jsdelivr.net/npm/pele@1.13.0/dist/esm/lazy.js"',
    "index.css": 'a { background: url("./static/icon.svg") }',
    "static/giscus/dark.css": 'a { background: url("https://github.githubassets.com/x.gif") }',
  })

  assert.deepEqual(await findOutsideLoads(root), { loads: [], filesRead: 3 })
})

test("every way a page can load from another host is found", async (t) => {
  const root = await site(t, {
    "page.html":
      '<link rel="preconnect" href="https://fonts.example"/>' +
      "<script src=//cdn.example/a.js></script>" +
      '<script src="https://cdn.jsdelivr.net/npm/pele@1/x.js"></script>' +
      '<img srcset="./a.png 1x, https://img.example/b.png 2x"/>' +
      '<video poster="https://media.example/p.jpg"></video>' +
      "<style>p { background: url(https://style.example/i.png) }</style>" +
      '<script>s.src = "https://inline.example" + "/x.js"</script>',
    "static/scripts/graph.js": 'load("https://cdn.jsdelivr.net/npm/d3@7.9.2/dist/d3.min.js")',
    "index.css":
      '@import "https://css.example/a.css"; a { background: url(//proto.example/i.png) }',
  })

  const { loads } = await findOutsideLoads(root)
  assert.deepEqual(
    loads.map(({ file, address }) => `${file} ${address}`),
    [
      "index.css https://css.example/a.css",
      "index.css //proto.example/i.png",
      "page.html https://fonts.example",
      "page.html //cdn.example/a.js",
      "page.html https://cdn.jsdelivr.net/npm/pele@1/x.js",
      "page.html https://img.example/b.png",
      "page.html https://media.example/p.jpg",
      "page.html https://style.example/i.png",
      "page.html https://inline.example",
      "static/scripts/graph.js https://cdn.jsdelivr.net/npm/d3@7.9.2/dist/d3.min.js",
    ],
  )
})
