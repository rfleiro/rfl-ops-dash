# dashboards

Static, dependency-free dashboards. No build step, no backend.

## Layout

    index.html          hub — lists the dashboards
    shared/
      core.js           engine: config, API client, state, sync, rendering
      style.css         design tokens and components
    <id>/
      index.html        one dashboard: its manifest only

Each dashboard has a short `id` that namespaces its stored settings, so they
never collide and each can point at a different data source.

## Adding a dashboard

1. Copy an existing `<id>/` folder to a new one
2. Edit the manifest in its `index.html` (`id`, `title`, data path, sections)
3. Add a row to the registry in the root `index.html`

## Configuration

The data repository and access token are entered at runtime, per dashboard, and
stored only in the browser's own `localStorage`. Nothing is committed here — no
data, no credentials, no analytics, no third-party scripts. Data requests go only
to `api.github.com`; pages also load fonts from Google Fonts. Each page's content
security policy enforces these limits.

## Removed pages

Removed pages stay in the history. To bring one back, restore its folder from
the commit named here and add its row to the registry in the root `index.html`
again (the row is in the same commit).

| Page | Removed | Last commit with it | Restore |
|---|---|---|---|
| `focus/` | 2026-12-24 | `909c4ff` | `git checkout 909c4ff -- focus/` |
| `health/` | 2026-12-25 | `c18140b` | `git checkout c18140b -- health/` |
| `sports/` | 2026-12-25 | `e4928e7` | `git checkout e4928e7 -- sports/` |
| `strength/` | 2026-12-25 | `e4928e7` | `git checkout e4928e7 -- strength/` |

A restored page needs its data files in the data repository as they were then.
