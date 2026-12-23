# Automatic publication from a private Obsidian vault

The publisher container scans a synchronized vault without relying on filesystem change
notifications. It exports only notes whose YAML frontmatter contains the Boolean property
`publish: true` and a `permalink`, together with the local attachments referenced by those notes.

Quartz never receives the complete vault. Nginx receives only a successfully generated static
release.

Why it works this way is in the fork's decision records, `docs/decisions/` (D-101 onward).

## Where a note is published

A note is published at its `permalink`, never at its path in the vault, so the site reveals
nothing of how the vault is organised (D-103). The note stays where it is; only the copy given to Quartz
is placed at `<permalink>.md`. Every attachment a published note uses is placed in one
`attachments/` folder, by file name.

The note with `permalink: index` is the site's home page: it replaces Quartz's default one
("Welcome to Quartz"), and it is accepted whatever `PUBLISH_PERMALINK_PREFIXES` says. Without such a
note, the default home page stays.

In that copy, every link or embed that points to a published note or an attachment is rewritten
to its site path (`[[Design notes]]` becomes `[[articles/design|Design notes]]`, keeping the text
the reader sees). A link to a published note shows its label, or else
the note's name, never the folders it was written with.

A link to a note that is not published, or that doesn't exist, becomes a link to `/not-published`,
an address where nothing is ever published, without the note's folders or heading: on the site it
shows dimmed, as an unresolved link, and leads to the 404 page, an honest sign of a publishing
mistake (D-104). Without a label of its own, it shows the note's name. A link can also name
something of the site that is no vault file, such as `[[blog/]]` for a folder of the site, a
published page by its permalink or a tag page (`[[tags/idea]]`), and is then left as written.

A note marked `publish: true` is refused, left unpublished with a warning in the log, when:

- it has no `permalink`, or the permalink is not a plain relative path (no `..`, no empty part);
- its permalink is, or sits under, `not-published`, where links to unpublished notes lead, or one
  of its `aliases` is;
- `PUBLISH_PERMALINK_PREFIXES` is set (for example `blog,articles`) and the permalink does not
  start with one of those folders followed by a page name. Each prefix is a part of the site,
  with its own listing page.

A warning is logged once, when it first appears, not at every scan; it is logged again if it goes
away and comes back, and when the service restarts. A failed publication is likewise logged once
until it fails differently. Warnings name the note and never quote its text: invalid frontmatter
is reported by its line and column only (D-106).

## Publication boundary

The exporter recognizes local files referenced through:

- Obsidian wikilinks and embeds, such as `![[photo.png]]` and `[[manual.pdf]]`
- Markdown links and images
- HTML `src` and `href` attributes
- the `cover`, `image`, and `socialImage` frontmatter properties

It deliberately fails the build when:

- a required local attachment cannot be resolved;
- a short attachment name is ambiguous;
- a published note transcludes an unpublished Markdown note, or names one in an HTML `src` or
  `href`;
- a reference-style Markdown link (`[text][ref]`) names a vault file;
- two files would be published at the same site path (two permalinks that differ only by case,
  or two attachments with the same file name in different folders); or
- a selected source file changes while the publication snapshot is being copied.

Regular links to unpublished notes lead nowhere, and those notes are never copied. Symbolic
links in the vault are ignored. External URLs do not cause remote content to be downloaded.

## Release layout

The host output directory has this shape:

```text
/srv/quartz-output/
├── current -> releases/<release-id>
├── releases/
│   ├── <release-id>/
│   └── <older-release-id>/
└── .publisher/
    └── state.json
```

The `current` link is replaced atomically only after Quartz finishes successfully and the new
release contains `index.html`. A failed export or build leaves the previous link untouched.

After each switch, and when the service starts, the publisher deletes old releases: it keeps the
last `KEEP_RELEASES` releases to go live (3 by default), for a rollback, and deletes the others,
so a note that is no longer published doesn't stay on disk for long (D-105). The release `current` points
to is always kept and counts among them, even after a rollback made by hand. Unfinished builds left
by an interrupted run are deleted too. Nothing else in `releases/` is touched.

## Get the publisher image

Every push to `main` builds the image with GitHub Actions (`.github/workflows/publisher-image.yaml`)
and publishes it to GitHub's container registry as `ghcr.io/<owner>/quartz-publisher`, tagged `main`
(the latest build) and `sha-<short commit>` (each build, for a rollback). A server that follows the
`main` tag, for example with Podman's auto-update, runs every push to `main`.

To build it yourself instead, from the Quartz repository:

```bash
sudo podman build --file Dockerfile.publisher --tag localhost/quartz-publisher:v5 .
```

Either way, the image build runs the publisher tests, the Quartz type check, and the formatting
check. The provided unit is a system service and therefore uses root's Podman image store; if you
convert it to a per-user service, pull or build the image with that same user instead.

## Configure systemd

Copy the provided files and edit the host paths:

```bash
sudo cp deploy/quartz-publisher.service /etc/systemd/system/
sudo cp deploy/quartz-publisher.env.example /etc/quartz-publisher.env
sudoedit /etc/quartz-publisher.env
```

The account running the service must be able to read `VAULT_HOST_DIR` and write
`OUTPUT_HOST_DIR`. The container doesn't need root: it runs as any user, one the image doesn't know
included (`--user <uid>:<gid>`, for example the vault's owner, so the vault is read through its
normal permissions), as long as that user can write `OUTPUT_HOST_DIR`. Every build of the image
checks this by publishing a note as an unknown user, with no network and no capabilities. If SELinux is enforcing, assign an appropriate container-readable label to
the vault and a container-writable label to the output directory instead of broadly disabling
label enforcement.

Then enable the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now quartz-publisher.service
sudo journalctl --unit quartz-publisher.service --follow
```

With the defaults, a changed publication set must be identical in two scans one minute apart.
This avoids dependence on unreliable mount watchers and reduces the chance of building during a
sync operation (D-105). If a source changes while being copied, verification aborts the release anyway.

## Configure Nginx

Point Nginx only at the generated `current` link, never at the synchronized vault:

```nginx
server {
    listen 80;
    server_name notes.example.com;

    root /srv/quartz-output/current;
    index index.html;
    error_page 404 /404.html;

    location / {
        try_files $uri $uri.html $uri/ =404;
    }
}
```

## Configure the site

The site's Quartz configuration is not part of this repository (D-107). Quartz reads one file,
`quartz.config.yaml`, which the publisher writes before each build. That file only lists the
configurations Quartz merges, with its `extends`, each one overriding the previous: Quartz's
defaults (`quartz.config.default.yaml`, in the image), the fork's own
(`scripts/publisher/fork-defaults.yaml`: the upstream features this fork keeps switched off, D-110,
and the maths and graph plugins, off because their pages load files from a CDN, D-108),
then each file listed in `QUARTZ_CONFIG_LAYERS`, in order. A deployment can, for example, write a few
settings of its own in one layer and leave the next one for the site's owner to edit on the server.
A layer only holds what it changes:

```yaml
configuration:
  pageTitle: My notes
  baseUrl: notes.example.com
  analytics: null
plugins:
  - source: "@quartz-community/explorer"
    enabled: false
```

- The merge rules are Quartz's own, in `docs/configuration.md`, "Extending the default
  configuration". In short: maps merge key by key, any other value, a list included, replaces the
  one before it whole, and `null` removes a setting, so that Quartz's built-in value applies
  (`analytics: null` means no analytics).
- A plugin entry changes only the fields it names in that plugin's entry. A layer can't add a
  plugin the defaults don't list, since plugins are installed when the image is built; such a layer
  fails the build.
- To switch on a feature the fork keeps off, set in a layer what the comment on its entry in
  `scripts/publisher/fork-defaults.yaml` says.
- A layer file that doesn't exist counts as empty, and JSON works too, being YAML.
- A layer can't have an `extends` of its own; such a layer fails the build.
- Quartz reads a copy of each layer that the publisher checked, so an error of Quartz's own about a
  layer, such as a key starting with `$`, names the copy: `.publisher-work/site-layers/2-local.yaml`
  is the second layer of the list, `local.yaml`.
- The layers are read at every scan: a change to one rebuilds the site, after the same stable scans
  as a note, without restarting the service. An invalid layer fails the build, reported by its line
  and column, and the site keeps its last release.
- Mount the folder holding the layers rather than each file, so a layer can be created or replaced
  while the service runs. Don't mount a `quartz.config.yaml` into the container: the publisher
  writes that file itself, with or without layers.

Set at least `baseUrl` to the public hostname, so RSS, sitemap and social metadata use the correct
canonical URL.

A visitor's browser contacts only the site itself (D-108), and the fork's defaults see to it:
fonts come from the site (`configuration.theme.fontOrigin: local`), there is no analytics script,
and the maths and graph plugins, which load files from a CDN, are off. The fonts of the default
typography are in `quartz/static/fonts` (with their licences), declared in
`quartz/styles/custom.scss`; another font needs its files there and its own `@font-face` rules. To
check a built site, run `node scripts/publisher/outside-loads.mjs <site folder>`, as every build of
the image does.

## Manual one-shot validation

The same image can perform one scan and exit:

```bash
podman run --rm \
  --network none \
  --volume /srv/sync/obsidian-vault:/vault:ro \
  --volume /srv/quartz-output:/output:rw \
  --env RUN_ONCE=true \
  localhost/quartz-publisher:v5
```

Inspect `/srv/quartz-output/current` and `.publisher/state.json` before connecting Nginx.
