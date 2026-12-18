# Meshviewer (Grav plugin)

Shows 3D models (PLY, STL, OBJ, GLB, glTF) **while they are still loading**: first the points appear as a colored point cloud, and as soon as the faces have been loaded, the finished model is shown. Textures load in parallel; the points get their color as soon as the image and the texture coordinates are available. The format is detected automatically.

Based on `mesh-viewer.js` (three.js). three.js is included in the plugin, no external server is needed.

## Installation

1. Copy the `meshviewer` folder to `user/plugins/` (or unzip the ZIP file there). The folder must be named `meshviewer`.
2. Enable the plugin in the admin area under "Plugins", or set `enabled: true` in `user/config/plugins/meshviewer.yaml`.

Requires Grav 1.7 or newer.

## Adding a model

Put the model file in the page folder, next to the `.md` file. Companion files (`.mtl`, texture images) go in the same folder.

### Markdown

```markdown
[mesh-viewer src="model.glb"]

[mesh-viewer src="scan.ply" height="400px" background="#ffffff"]

[mesh-viewer src="logo.obj" width="50%" transparent="true" point-size="3"]
```

Put the shortcode on its own line. With a backslash in front (`\[mesh-viewer …]`) it is not replaced but shown as text, for example in documentation.

### Twig (in a template)

```twig
{{ mesh_viewer({ src: 'model.glb', height: '400px', background: '#202020' }) }}
```

### Defaults per page

The page header (front matter) can override the settings for all viewers on a page:

```yaml
---
title: My model
meshviewer:
  height: 300px
  background: '#ffffff'
---
```

Order of precedence, later wins: plugin settings, page header, attributes in the shortcode or Twig call.

## Settings

All values can be set in the admin area (Plugins → Meshviewer) or in `user/config/plugins/meshviewer.yaml`. All except `enabled`, `three_source` and `three_cdn_url` can also be overridden per page and per viewer.

| Option | Default | Meaning |
|---|---|---|
| `width` | `100%` | Width. Allowed: a number with `px`, `%`, `vw`, `em` or `rem` |
| `height` | `500px` | Height. Allowed: a number with `px`, `%`, `vh`, `em` or `rem`. A number without a unit counts as `px`. |
| `background` | `#181a1f` | Background color as a hex value (`#rgb` or `#rrggbb`) |
| `transparent` | `false` | Transparent background, the page shows through. Takes precedence over `background`. |
| `point_size` | `2` | Point size of the cloud in pixels (1 to 20) |
| `lazy` | `true` | Loading starts only when the viewer scrolls into view |
| `show_status` | `true` | Small status label in the viewer (point count, errors) |
| `three_source` | `local` | `local`: three.js from the plugin. `cdn`: from the address below. |
| `three_cdn_url` | jsdelivr, three@0.170.0 | Base address of the three.js package, ends with `/` |

In the shortcode, `point-size` may be used instead of `point_size`. Invalid values (for example a broken color) are replaced by the default; nothing is put into the HTML unchecked.

## Formats

| Format | Points first | Colors | Textures |
|---|---|---|---|
| PLY (ASCII and binary) | yes | per point | yes |
| STL (ASCII and binary) | yes | binary only, not standardized | no |
| OBJ | yes | `v x y z r g b` | yes, via `.mtl` or an image in the folder |
| GLB | yes, except with Draco/Meshopt | vertex colors | one embedded image |
| glTF | no, appears complete | as in the model | also external `.bin` and images in the same folder |

STL has neither a point list nor face connectivity. If you can choose the format, use PLY. Colors from PLY, OBJ and STL are treated as sRGB. Faces with more than three corners are split into triangles (only convex faces come out correctly). For OBJ only the first texture is used, for GLB only the base color texture.

## Notes

- **Files in the page folder:** `src` is a file name without a path. Full addresses (`https://…`, the other server then needs CORS) and paths from the site root (`/user/…`) are also allowed. Allowed extensions: `ply`, `stl`, `obj`, `glb`, `gltf`.
- **Large files:** The web server should deliver them with compression or at least streaming. Several million triangles need a lot of memory in the browser.
- **Axes:** Nothing is rotated. Models with Z up (common for STL/PLY) appear tilted.
- **No WebGL:** A message is shown instead of the viewer; the other viewers on the page keep working.
- **Several viewers on one page:** Possible. Each has its own WebGL context, and browsers allow only about 8 to 16 at the same time.
- **Your own JavaScript:** The viewer is attached to the element: `document.querySelector('.mesh-viewer').meshViewer` (methods such as `load()`, `clear()`, `dispose()`, `three.camera`, `three.scene`).
- **Status messages:** The texts in the status label are fixed in English. With `show_status: false` they are hidden.
- **Content Security Policy:** The plugin outputs an import map and a module script. With a strict CSP these must be allowed.
- **Caching:** The plugin's part of the page content is cached by Grav together with the page. Grav clears the cache itself after the plugin settings change.

## Structure

| File | Content |
|---|---|
| `meshviewer.php` | Plugin: shortcode, Twig function, loads the scripts only on pages with a viewer |
| `meshviewer.yaml` | Default values |
| `blueprints.yaml`, `languages.yaml` | Admin form (English and German) |
| `js/mesh-viewer.js` | Viewer library |
| `js/meshviewer-init.js` | Starts the viewers from the `data` attributes |
| `css/meshviewer.css` | Style for the status label and error message |
| `vendor/three/` | three.js 0.170.0 with the required add-ons (MIT license) |

## Tested

In Grav 1.7.53 with the Quark theme and headless Chromium: shortcode with several viewers per page, different sizes and colors, transparent background, page header override, Twig function, file names with underscores and spaces, GLB with texture, OBJ with `.mtl` and texture, binary STL, glTF with an external `.bin`, error cases (missing file, `..` in the path, wrong extension, injected color values), no-WebGL fallback, switching to the CDN, and the admin form's validation using Grav's own classes. Not tested: the form in the real admin area, Grav 2.x, real files from CAD or scanning software.
