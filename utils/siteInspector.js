const axios = require('axios');

const REQUEST_TIMEOUT_MS = 8000;
const USER_AGENT = 'Mozilla/5.0 (compatible; BotzaDemoPreview/1.0)';

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function headersBlockFraming(headers) {
  const xfo = (headers['x-frame-options'] || '').toLowerCase();
  if (xfo.includes('deny') || xfo.includes('sameorigin')) return true;

  const csp = (headers['content-security-policy'] || '').toLowerCase();
  if (csp.includes('frame-ancestors')) return true;

  return false;
}

/**
 * Checks whether a target URL can be embedded in an iframe by inspecting
 * X-Frame-Options / CSP frame-ancestors headers. Throws if the site is
 * entirely unreachable (DNS failure, timeout, connection refused).
 */
async function checkIframeBlocked(targetUrl) {
  const requestConfig = {
    timeout: REQUEST_TIMEOUT_MS,
    headers: { 'User-Agent': USER_AGENT },
    validateStatus: () => true,
    maxRedirects: 5,
  };

  try {
    const headResponse = await axios.head(targetUrl, requestConfig);
    return headersBlockFraming(headResponse.headers);
  } catch {
    // Some servers reject HEAD; fall back to GET before treating as unreachable.
    const getResponse = await axios.get(targetUrl, requestConfig);
    return headersBlockFraming(getResponse.headers);
  }
}

/**
 * Fetches the raw HTML of the target URL for same-origin mirroring.
 */
async function fetchHtml(targetUrl) {
  const response = await axios.get(targetUrl, {
    timeout: REQUEST_TIMEOUT_MS,
    headers: { 'User-Agent': USER_AGENT },
    responseType: 'text',
    validateStatus: (status) => status >= 200 && status < 400,
  });
  return response.data;
}

/**
 * Injects a <base href> tag right after the opening <head> tag so that
 * relative asset paths on the mirrored page keep resolving against the
 * original site.
 */
function injectBaseTag(html, targetUrl) {
  const baseTag = `<base href="${targetUrl}">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}\n${baseTag}`);
  }
  // No <head> tag found; prepend one so the base still applies.
  return `<head>${baseTag}</head>${html}`;
}

const ASSET_TAG = /<(link|script|img)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;

/**
 * Returns the absolute URL a <link>/<script>/<img> tag loads if it lives on
 * the target site's own origin, otherwise null.
 */
function sameOriginAssetUrl(tag, targetUrl) {
  const match = tag.match(/\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  if (!match) return null;
  try {
    const url = new URL((match[1] ?? match[2] ?? match[3]).trim(), targetUrl);
    // Cloudflare serves /cdn-cgi/ itself, without the site's own headers.
    if (url.pathname.startsWith('/cdn-cgi/')) return null;
    return url.origin === new URL(targetUrl).origin ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Some sites send Cross-Origin-Resource-Policy: same-origin on their CSS,
 * scripts and images, so the browser refuses to load them on our mirrored
 * page and it shows up unstyled. That header only applies to non-CORS
 * requests, so if the site also sends Access-Control-Allow-Origin: *, adding
 * a crossorigin attribute makes the assets load.
 *
 * One asset is probed first, because adding crossorigin on a site without
 * that CORS header would break assets that currently load fine.
 */
async function allowCrossOriginAssets(html, targetUrl) {
  const assetTags = (html.match(ASSET_TAG) || []).filter((tag) => sameOriginAssetUrl(tag, targetUrl));
  const probeTag = assetTags.find((tag) => /^<link\b/i.test(tag) && /\brel\s*=\s*["']?stylesheet\b/i.test(tag))
    || assetTags.find((tag) => !/^<link\b/i.test(tag));
  if (!probeTag) return html;

  let headers;
  try {
    ({ headers } = await axios.head(sameOriginAssetUrl(probeTag, targetUrl), {
      timeout: REQUEST_TIMEOUT_MS,
      headers: { 'User-Agent': USER_AGENT },
    }));
  } catch {
    return html;
  }

  const blocked = /^same-(origin|site)$/i.test((headers['cross-origin-resource-policy'] || '').trim());
  const corsAllowed = (headers['access-control-allow-origin'] || '').trim() === '*';
  if (!blocked || !corsAllowed) return html;

  return html.replace(ASSET_TAG, (tag, name) => {
    if (/\scrossorigin\b/i.test(tag) || !sameOriginAssetUrl(tag, targetUrl)) return tag;
    return `<${name} crossorigin${tag.slice(name.length + 1)}`;
  });
}

/**
 * Builds the fixed-position Botza widget overlay markup, injected into both
 * the iframe wrapper page and the mirrored HTML page.
 */
function buildWidgetOverlaySnippet({ widgetScriptUrl, chatbotId }) {
  if (!widgetScriptUrl) return '';
  return `
<div id="botza-demo-overlay" style="position:fixed;bottom:24px;right:24px;z-index:2147483647;"></div>
<script src="${widgetScriptUrl}" data-chatbot-id="${chatbotId || ''}" async></script>
`;
}

/**
 * Blocks navigation away from the mirrored page: link clicks and form
 * submits are intercepted so the demo stays on this page (and keeps the
 * Botza widget visible) instead of leaving to another page on the target site.
 */
function buildNavigationBlockerSnippet() {
  return `
<script>
(function () {
  document.addEventListener('click', function (event) {
    var link = event.target && event.target.closest && event.target.closest('a');
    if (link) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
  document.addEventListener('submit', function (event) {
    event.preventDefault();
    event.stopPropagation();
  }, true);
})();
</script>
`;
}

module.exports = {
  isValidHttpUrl,
  checkIframeBlocked,
  fetchHtml,
  injectBaseTag,
  allowCrossOriginAssets,
  buildWidgetOverlaySnippet,
  buildNavigationBlockerSnippet,
};
