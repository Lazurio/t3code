# Lazurio brand assets

Lazurio's brand assets in this repository are:

- `symbol-color.svg` and `symbol-color-dark.svg` in this folder,
- the web icon set in this folder (`favicon.ico`, `favicon-16x16.png`, `favicon-32x32.png`,
  `apple-touch-icon.png`, `icon-192x192.png`, `icon-512x512.png`), and
- `apps/web/public/assets/avatar.webp`.

The MIT License in the repository's `LICENSE` covers only the source code and does not cover these
brand assets; all rights in them are reserved. They may be used only to identify Lazurio Chat,
Lazurio App and Buddy in Lazurio's own distributions. A third-party fork outside Lazurio must
replace them.

`symbol-color.svg` and `symbol-color-dark.svg` are the Lazurio symbol for light and dark ground,
copied unchanged from the Lazurio design system (`content/brand/logo/`, at `22265ef2`). The logo
manual allows only the whole approved asset: never edit, redraw or recolour these files. To update
them, copy the new approved files over these. LazurioPlatform vendors the same light symbol in
`src/shell/vendor/lazurio/`.

The 6 web icon files (`favicon.ico` containing 16/32/48 px PNG icons, `favicon-16x16.png`,
`favicon-32x32.png`, `apple-touch-icon.png` at 180×180, `icon-192x192.png` and `icon-512x512.png`)
are resized directly from the approved 1024×1024 Lazurio symbol icon in `Lazurio/lazurio-app`
(`apps/desktop/build/icon.png`, Git blob SHA `a47853c25ded1f70a7dd3f71a8f8c0ce97be0074`, rendered
from the same unmodified `symbol-color.svg`). `scripts/apply-lazurio-brand-assets.mjs` copies them
into the built web client directory for every CLI archive and OCI image.

`apps/web/public/assets/avatar.webp` is Mattyčus, Buddy's default character, for Buddy's surface
and the Lazurio shell's Buddy launcher, which loads it from Buddy's origin at `/assets/avatar.webp`.
It is `content/brand/buddy/mattycus-idle.png` of the design system (at `d65ecf3c`, sha256
`5ea4b58d…48b5bc`), re-encoded as lossless WebP with the same pixels. The design system allows
Mattyčus only on Buddy and Guide surfaces.
