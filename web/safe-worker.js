// Starts background workers so that the page's Content-Security-Policy covers
// them too. A worker loaded straight from an address only follows a policy sent
// by the server, and GitHub Pages sends none, so the "no outside connections"
// rule in index.html would stop at the page. A worker started from a blob:
// address inherits the page's policy instead.

export const SITE = new URL("./", import.meta.url).href;
const starters = new Map();

function starter(path, module) {
  const url = JSON.stringify(new URL(path, SITE).href);
  const code = module ? `import ${url};` : `self.SITE = ${JSON.stringify(SITE)}; importScripts(${url});`;
  return URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
}

// Classic workers get a global SITE: addresses inside them are no longer
// relative to the site, so they put SITE in front of each one.
export function safeWorker(path, { module = false } = {}) {
  if (!starters.has(path)) starters.set(path, starter(path, module));
  return new Worker(starters.get(path), module ? { type: "module" } : undefined);
}
