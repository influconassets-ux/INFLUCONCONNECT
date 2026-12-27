# Fonts

Self-hosted because the Content-Security-Policy sets `font-src 'self'`: a CDN
font would be blocked, and a fallback stack is not the typeface the screens
were drawn for.

| File                   | Family               | Licence                   |
| ---------------------- | -------------------- | ------------------------- |
| `archivo-latin.woff2`  | Archivo (variable)   | SIL Open Font License 1.1 |
| `faustina-latin.woff2` | Faustina             | SIL Open Font License 1.1 |
| `notodeva-deva.woff2`  | Noto Sans Devanagari | SIL Open Font License 1.1 |

Devanagari is here, not optional: customers write in Hindi, and staff read
their names and messages on every screen.

The console keeps its own copy at `frontend/console/public/fonts`. Next serves
`public/` per app, so a shared folder would not reach both.
