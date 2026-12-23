This repository is AI-managed. These agent rules apply only to the owner's own agents, not to anyone else's.

The repository is public: write everything in it, commit messages and history included, for anyone to read. Nothing about the owner's own setup goes in (domains, server names, paths on their machines, accounts); that belongs to the deployment's infrastructure, which supplies it as settings.

It is Quartz (upstream: `https://github.com/jackyzha0/quartz`, branch `v5`) plus a publisher service that builds a public site from the notes of a private Obsidian vault. How the publisher works and how to run it: `docs/publisher-service.md`.

## Tenets

What the publisher must do, set by the owner. They outweigh any technical choice.

- Marking a note is all it takes to publish it: after that it goes online by itself (D-102).
- Publishing is an explicit opt-in, note by note (`publish: true`), never by folder or by default (D-102).
- A note is published from where it lives, as it is: publishing never requires moving a note or restructuring the vault (D-102).
- The site never shows where a note sits in the vault: a note is published at its `permalink`, and a note without one is refused (D-103).
- A note that isn't published never goes out because a published note links to it (D-104).
- A link to an unpublished note stays visible as a link that leads nowhere, so a publishing mistake shows as one; it is never hidden or removed (D-104).
- A visitor's browser contacts only the site itself: fonts are served from the site, never from Google Fonts (D-108).
- Quartz's own frontmatter fields are the starting point (`publish`, `permalink`, `title`, `description`, `tags`); the publisher only adds what Quartz doesn't do (D-102).

## How this repo differs from upstream

Keep upstream's files as they are, so a resync stays a plain merge of upstream `v5`. What is this repo's own:

- `scripts/publisher/` (the publisher and its tests, run with `npm run test:publisher`), `Dockerfile.publisher`, `.github/workflows/publisher-image.yaml` (which builds its image), `.dockerignore`, `deploy/`, `docs/publisher-service.md`, `docs/decisions/` and `content/index.md` (the default home page).
- `package.json`: the `test:publisher` script.
- `quartz/static/fonts/` (the default typography's font files, with their licences) and their `@font-face` rules in `quartz/styles/custom.scss`, Quartz's file for a site's own styles.
- `.gitignore`: `.publisher-work`, the publisher's scratch folder, and `quartz.config.yaml`, which the publisher writes before each build, pointing Quartz to its defaults, then the fork's defaults, then the deployment's configuration layers: a site's configuration belongs to its deployment, not to this repository (D-107). [P376, P755]

When resyncing with upstream, switch each new upstream feature off with an entry in `scripts/publisher/fork-defaults.yaml` until the owner says yes to it (D-110), and check whether `quartz.config.default.yaml` removed or renamed a plugin: a deployment's layer that names it then fails its publication (D-107). [P376, P755]

## Decisions of the fork

The fork's code decisions are numbered records in `docs/decisions/`, listed in its `README.md`, numbered from D-101 up (`D-1NN.md`) and kept in the fork, never in a pull request to upstream. Before changing what a record covers, read it, and when a choice changes, change its record in the same piece of work.
