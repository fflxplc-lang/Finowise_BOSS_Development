# UI redesign, 30-12-2026

A new look and a faster way to log a service. Routes, saves, permissions and stored records are as they were.

## Where things are
| File | What it holds |
|---|---|
| `public/boss-ui.css` | Status colours, shared components, the phone layout, print styles. Loaded after the styles in `index.html`. |
| `public/boss-ui.js` | Icons, toasts, the Log service drawer, the dashboard's opening block, the service record. |
| `public/index.html` `:root`, `THEME_PRESETS` | Navy and gold tokens. The earlier teal and orange is a preset in Appearance ("Teal & Orange (earlier look)"). |
| `server.js` `authShell`, `loginPage` | Sign-in, two-step code and password pages. |
| `public/fonts`, `public/brand/logo.svg` | Plus Jakarta Sans (OFL, licence beside it) and the mark as a vector. Both are served before sign-in. |

Both `boss-ui` files are part of `BUILD_ID`, so an open tab is told when they change.

## What is new
- **Sign-in:** split screen, show password, "Remember this device for 7 days" (on by default, as before; off, the session ends with the browser), and what to do about a forgotten password.
- **Shell:** 64px top bar with Log service, grouped menu with line icons, role badge. Below 768px, a bottom bar.
- **Dashboard:** period, four figures, Needs attention and two charts above the configured widgets, which are unchanged.
- **DST:** day stepper, row actions (complete with Undo, service record, edit, delete), totals of what is listed, cards on a phone. Log service opens a drawer that saves through `saveTaskForm`; the full page form is one press away.
- **DBT:** totals of what is listed (declined entries are left out), amounts aligned right.
- **Service record:** a printable summary of a service with its status and history. A DST record holds no amounts, so it states that it is not a tax invoice or payment receipt.

## Settings (all optional)
`CRM_SUPPORT_URL`, `CRM_PRIVACY_URL`, `CRM_TERMS_URL`: links under the sign-in form, shown only when set.

## Tests
`tests/suites/ui-redesign.js` is new. `b2c-18` now reads the top bar's height instead of expecting 46px.
