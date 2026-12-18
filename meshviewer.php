<?php
namespace Grav\Plugin;

use Grav\Common\Page\Interfaces\PageInterface;
use Grav\Common\Plugin;
use RocketTheme\Toolbox\Event\Event;

/**
 * Meshviewer: shows 3D models as a point cloud while they are still loading.
 *
 * Three ways to use it:
 *   Markdown:     [mesh-viewer src="model.glb" height="400px" background="#000000"]
 *   Twig:         {{ mesh_viewer({ src: 'model.glb', height: '400px' }) }}
 *   Page header (defaults per page):  meshviewer: { height: 300px }
 */
class MeshviewerPlugin extends Plugin
{
    private const VERSION = '1.0.0';   // keep in sync with blueprints.yaml
    private const EXTENSIONS = ['ply', 'stl', 'obj', 'glb', 'gltf'];
    // With a leading backslash (\[mesh-viewer ...]) the text stays unchanged, e.g. for documentation
    private const SHORTCODE = '/(?<!\\\\)\[mesh-viewer((?:\s+[\w-]+="[^"]*")*)\s*\]/i';

    public static function getSubscribedEvents(): array
    {
        return ['onPluginsInitialized' => ['onPluginsInitialized', 0]];
    }

    public function onPluginsInitialized(): void
    {
        if ($this->isAdmin()) {
            return;
        }
        $this->enable([
            'onTwigInitialized'   => ['onTwigInitialized', 0],
            'onPageContentRaw'    => ['onPageContentRaw', 0],
            'onOutputGenerated'   => ['onOutputGenerated', 0],
        ]);
    }

    public function onTwigInitialized(): void
    {
        $this->grav['twig']->twig()->addFunction(new \Twig\TwigFunction(
            'mesh_viewer',
            fn(array $context, array $options = []) => $this->render($context['page'] ?? $this->grav['page'], $options),
            ['needs_context' => true, 'is_safe' => ['html']]
        ));
    }

    /** Replaces [mesh-viewer ...] in the Markdown before it is processed (so underscores in file names stay intact). */
    public function onPageContentRaw(Event $event): void
    {
        /** @var PageInterface $page */
        $page = $event['page'];
        $content = $page->getRawContent();
        if (stripos($content, '[mesh-viewer') === false) {
            return;
        }
        $content = preg_replace_callback(self::SHORTCODE, function (array $m) use ($page) {
            preg_match_all('/([\w-]+)="([^"]*)"/', $m[1], $pairs, PREG_SET_ORDER);
            $options = [];
            foreach ($pairs as $p) {
                $options[$p[1]] = html_entity_decode($p[2], ENT_QUOTES);
            }
            // On its own line with blank lines around it, so Markdown does not wrap the block in <p>
            return "\n\n" . $this->render($page, $options) . "\n\n";
        }, $content);
        $page->setRawContent($content);
    }

    /** Adds the import map, stylesheet and start script to the <head> once, only on pages with a viewer. */
    public function onOutputGenerated(): void
    {
        $output = $this->grav->output;
        if (!is_string($output) || strpos($output, 'class="mesh-viewer"') === false
            || strpos($output, 'id="meshviewer-config"') !== false) {
            return;
        }
        $boot = $this->bootstrapHtml();
        $pos = stripos($output, '</head>');
        if ($pos === false) {
            return;   // not an HTML document (e.g. a feed), insert nothing
        }
        $this->grav->output = substr_replace($output, $boot, $pos, 0);
    }

    // ------------------------------------------------------------------

    private function bootstrapHtml(): string
    {
        $base = $this->threeBase();
        $plugin = $this->pluginUrl();
        $version = self::VERSION;
        $flags = JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_AMP;

        $importMap = json_encode(['imports' => [
            'three'         => $base . 'build/three.module.min.js',
            'three/addons/' => $base . 'examples/jsm/',
        ]], $flags);
        $config = json_encode([
            'dracoPath' => $base . 'examples/jsm/libs/draco/gltf/',
            'noWebgl'   => $this->grav['language']->translate('PLUGIN_MESHVIEWER.WEBGL_ERROR'),
        ], $flags);

        return "\n<link rel=\"stylesheet\" href=\"{$plugin}/css/meshviewer.css?v={$version}\">"
            . "\n<script type=\"importmap\">{$importMap}</script>"
            . "\n<script type=\"application/json\" id=\"meshviewer-config\">{$config}</script>"
            . "\n<script type=\"module\" src=\"{$plugin}/js/meshviewer-init.js?v={$version}\"></script>\n";
    }

    private function pluginUrl(): string
    {
        $relative = $this->grav['locator']->findResource('plugin://meshviewer', false);
        return rtrim($this->grav['base_url'], '/') . '/' . $relative;
    }

    private function threeBase(): string
    {
        $config = $this->config->get('plugins.meshviewer');
        if (($config['three_source'] ?? 'local') === 'cdn') {
            $url = (string)($config['three_cdn_url'] ?? '');
            if (preg_match('~^https://[^\s"\'<>]+/$~', $url)) {
                return $url;
            }
        }
        return $this->pluginUrl() . '/vendor/three/';
    }

    /** Builds the HTML of a viewer. Options: src, width, height, background, transparent, point_size, lazy, show_status */
    private function render(?PageInterface $page, array $options): string
    {
        $page ??= $this->grav['page'];
        $config = $this->mergeConfig($page, true);
        $lang = $this->grav['language'];

        // Allow both point-size and point_size
        $options = array_combine(array_map(fn($k) => str_replace('-', '_', (string)$k), array_keys($options)), $options);
        $get = fn(string $key, $default = null) => $options[$key] ?? $config->get($key, $default);

        $src = trim((string)($options['src'] ?? ''));
        if ($src === '') {
            return $this->error($lang->translate('PLUGIN_MESHVIEWER.SRC_MISSING'));
        }
        $url = $this->resolveSource($page, $src, $error);
        if ($url === null) {
            return $this->error($error);
        }

        $transparent = $this->bool($get('transparent', false));
        $point = min(20.0, max(1.0, (float)$get('point_size', 2)));
        $attrs = [
            'data-src'        => $url,
            'data-background' => $transparent ? 'transparent' : $this->color($get('background'), '#181a1f'),
            'data-point-size' => rtrim(rtrim(number_format($point, 2, '.', ''), '0'), '.'),
            'data-lazy'       => $this->bool($get('lazy', true)) ? '1' : '0',
        ];
        $style = sprintf('width:%s;height:%s;', $this->size($get('width'), '100%', false), $this->size($get('height'), '500px', true));

        $html = '<div class="mesh-viewer" style="' . $this->e($style) . '"';
        foreach ($attrs as $name => $value) {
            $html .= ' ' . $name . '="' . $this->e($value) . '"';
        }
        $html .= '>';
        if ($this->bool($get('show_status', true))) {
            $html .= '<div class="mesh-viewer-status"></div>';
        }
        return $html . '</div>';
    }

    /** Returns the URL of the model, or null (the message is then in $error). */
    private function resolveSource(PageInterface $page, string $src, ?string &$error): ?string
    {
        $lang = $this->grav['language'];
        $path = parse_url($src, PHP_URL_PATH) ?: '';
        if (!in_array(strtolower(pathinfo($path, PATHINFO_EXTENSION)), self::EXTENSIONS, true)) {
            $error = sprintf($lang->translate('PLUGIN_MESHVIEWER.FILE_TYPE_INVALID'), $src);
            return null;
        }
        // Full address or path from the site root: unchanged (other servers need CORS)
        if (preg_match('~^https?://~i', $src) || $src[0] === '/') {
            return $src;
        }
        // Otherwise a file in the page folder
        if (strpos($src, '..') !== false || strpos($src, "\0") !== false || strpos($src, '\\') !== false) {
            $error = sprintf($lang->translate('PLUGIN_MESHVIEWER.FILE_NOT_FOUND'), $src);
            return null;
        }
        $folder = rtrim(str_replace('\\', '/', $page->path()), '/');
        if (!is_file($folder . '/' . $src)) {
            $error = sprintf($lang->translate('PLUGIN_MESHVIEWER.FILE_NOT_FOUND'), $src);
            return null;
        }
        $root = rtrim(str_replace('\\', '/', GRAV_ROOT), '/');
        $segments = array_map('rawurlencode', explode('/', $src));
        return rtrim($this->grav['base_url'], '/') . substr($folder, strlen($root)) . '/' . implode('/', $segments);
    }

    private function size($value, string $default, bool $height): string
    {
        $value = trim((string)$value);
        if (is_numeric($value)) {
            $value .= 'px';
        }
        $units = $height ? 'px|%|vh|em|rem' : 'px|%|vw|em|rem';
        return preg_match('/^\d+(\.\d+)?(' . $units . ')$/', $value) ? $value : $default;
    }

    private function color($value, string $default): string
    {
        $value = trim((string)$value);
        return preg_match('/^#([0-9a-f]{3}|[0-9a-f]{6})$/i', $value) ? $value : $default;
    }

    private function bool($value): bool
    {
        return filter_var($value, FILTER_VALIDATE_BOOLEAN);
    }

    private function e($value): string
    {
        return htmlspecialchars((string)$value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }

    private function error(string $message): string
    {
        return '<div class="mesh-viewer-error">' . $this->e($message) . '</div>';
    }
}
