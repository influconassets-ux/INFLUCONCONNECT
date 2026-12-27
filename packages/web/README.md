# @influcon/web

What the customer's dashboard and InfluCon's console both need: the API
client, the few date and naming helpers that turn machine values into words
a person reads, and the design system's tokens and shared devices.

Shipped as TypeScript source rather than compiled output, and transpiled by
each Next app via `transpilePackages`. There is no build step, which keeps
the dev loop honest: an edit here is live in both apps immediately, with no
stale `dist` to mislead anybody.

Nothing in here knows which app is importing it. A device used by only one
screen belongs in that app's own stylesheet, not in `base.css`.
