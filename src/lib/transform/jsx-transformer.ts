import * as Babel from "@babel/standalone";

export interface TransformResult {
  code: string;
  error?: string;
  missingImports?: Set<string>;
  cssImports?: Set<string>;
}

// Helper to create a placeholder module
function createPlaceholderModule(componentName: string): string {
  return `
import React from 'react';
const ${componentName} = function() {
  return React.createElement('div', {}, null);
}
export default ${componentName};
export { ${componentName} };
`.trim();
}

export function transformJSX(
  code: string,
  filename: string,
  existingFiles: Set<string>
): TransformResult {
  try {
    const isTypeScript = filename.endsWith(".ts") || filename.endsWith(".tsx");
    const isJSXFile = filename.endsWith(".jsx") || filename.endsWith(".tsx");

    // Pre-process imports to handle missing files
    let processedCode = code;
    const importRegex =
      /import\s+(?:{[^}]+}|[^,\s]+)?\s*(?:,\s*{[^}]+})?\s+from\s+['"]([^'"]+)['"]/g;
    const imports = new Set<string>();
    const cssImports = new Set<string>();

    // Detect CSS imports
    const cssImportRegex = /import\s+['"]([^'"]+\.css)['"]/g;
    let cssMatch;
    while ((cssMatch = cssImportRegex.exec(code)) !== null) {
      cssImports.add(cssMatch[1]);
    }

    // Remove CSS imports from code
    processedCode = processedCode.replace(cssImportRegex, "");

    // Ensure React is in scope for JSX files (required by classic runtime)
    if (isJSXFile && !processedCode.match(/import\s+React[\s,{]/)) {
      processedCode = `import React from 'react';\n${processedCode}`;
    }

    let match;
    while ((match = importRegex.exec(code)) !== null) {
      if (!match[1].endsWith(".css")) {
        imports.add(match[1]);
      }
    }

    const result = Babel.transform(processedCode, {
      filename,
      presets: [
        ["react", { runtime: "classic" }],
        ...(isTypeScript ? ["typescript"] : []),
      ],
      plugins: [],
    });

    return {
      code: result.code || "",
      missingImports: imports,
      cssImports: cssImports,
    };
  } catch (error) {
    return {
      code: "",
      error: error instanceof Error ? error.message : "Unknown transform error",
    };
  }
}

// ---------------------------------------------------------------------------
// React shim source strings — these are embedded in the preview HTML and
// turned into blob URLs INSIDE the iframe so cross-realm import() works.
// They wrap the UMD globals loaded by <script> tags before any module runs.
// ---------------------------------------------------------------------------

const REACT_SHIM = `
const R = window.React;
export default R;
export const {
  useState, useEffect, useReducer, useCallback, useMemo, useRef,
  useContext, createContext, Component, PureComponent, Fragment,
  createElement, cloneElement, isValidElement, memo, forwardRef,
  lazy, Suspense, StrictMode, createRef, useImperativeHandle,
  useLayoutEffect, useDebugValue, startTransition, useId, Children,
  useTransition, useDeferredValue
} = R;
`.trim();

const REACT_DOM_SHIM = `
export default window.ReactDOM;
export const { createRoot, hydrateRoot, flushSync, findDOMNode, unmountComponentAtNode } = window.ReactDOM;
`.trim();

const REACT_DOM_CLIENT_SHIM = `
export const { createRoot, hydrateRoot } = window.ReactDOM;
export default window.ReactDOM;
`.trim();

const REACT_JSX_RUNTIME_SHIM = `
const { createElement, Fragment } = window.React;
function jsx(type, config, key) {
  if (key !== undefined) return createElement(type, { ...config, key });
  return createElement(type, config);
}
export { jsx, jsx as jsxs, Fragment };
`.trim();

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface ImportMapResult {
  /** Original virtual-FS path → Babel-compiled JS string. */
  compiledModules: Record<string, string>;
  /** Package name → CDN URL (for third-party imports we can't bundle). */
  thirdPartyUrls: Record<string, string>;
  /** Import path → placeholder module JS (for unresolved local imports). */
  placeholderModules: Record<string, string>;
  styles: string;
  errors: Array<{ path: string; error: string }>;
}

// ---------------------------------------------------------------------------
// createImportMap — compile all virtual files, collect third-party deps.
// Returns raw code strings, NOT blob URLs.  Blob URLs are created inside the
// iframe by the setup script so cross-realm dynamic import() works.
// ---------------------------------------------------------------------------

export function createImportMap(files: Map<string, string>): ImportMapResult {
  const compiledModules: Record<string, string> = {};
  const thirdPartyUrls: Record<string, string> = {};
  const placeholderModules: Record<string, string> = {};
  const existingFiles = new Set(files.keys());
  const allImports = new Set<string>();
  const allCssImports = new Set<{ from: string; cssPath: string }>();
  let collectedStyles = "";
  const errors: Array<{ path: string; error: string }> = [];

  // First pass: transform JS/TS files
  for (const [path, content] of files) {
    if (
      path.endsWith(".js") ||
      path.endsWith(".jsx") ||
      path.endsWith(".ts") ||
      path.endsWith(".tsx")
    ) {
      const { code, error, missingImports, cssImports } = transformJSX(
        content,
        path,
        existingFiles
      );

      if (error) {
        errors.push({ path, error });
        continue;
      }

      compiledModules[path] = code;

      if (missingImports) {
        missingImports.forEach((imp) => {
          const isPackage =
            !imp.startsWith(".") &&
            !imp.startsWith("/") &&
            !imp.startsWith("@/");

          if (isPackage && !imp.startsWith("react")) {
            thirdPartyUrls[imp] = `https://esm.sh/${imp}`;
          } else {
            allImports.add(imp);
          }
        });
      }

      if (cssImports) {
        cssImports.forEach((cssImport) =>
          allCssImports.add({ from: path, cssPath: cssImport })
        );
      }
    } else if (path.endsWith(".css")) {
      collectedStyles += `/* ${path} */\n${content}\n\n`;
    }
  }

  // Process CSS imports
  for (const { from, cssPath } of allCssImports) {
    let resolvedPath = cssPath;
    if (cssPath.startsWith("@/")) {
      resolvedPath = cssPath.replace("@/", "/");
    } else if (cssPath.startsWith("./") || cssPath.startsWith("../")) {
      const fromDir = from.substring(0, from.lastIndexOf("/"));
      resolvedPath = resolveRelativePath(fromDir, cssPath);
    }
    if (!files.has(resolvedPath)) {
      collectedStyles += `/* ${cssPath} not found */\n`;
    }
  }

  // Second pass: create placeholder modules for unresolved local imports
  for (const importPath of allImports) {
    if (importPath.startsWith("react")) continue; // handled by shims

    const isPackage =
      !importPath.startsWith(".") &&
      !importPath.startsWith("/") &&
      !importPath.startsWith("@/");

    if (isPackage) {
      thirdPartyUrls[importPath] = `https://esm.sh/${importPath}`;
      continue;
    }

    // Check whether the import is already covered by compiledModules
    const variations = [
      importPath,
      importPath + ".jsx",
      importPath + ".tsx",
      importPath + ".js",
      importPath + ".ts",
      importPath.replace("@/", "/"),
      importPath.replace("@/", "/") + ".jsx",
      importPath.replace("@/", "/") + ".tsx",
    ];

    const found = variations.some(
      (v) => compiledModules[v] !== undefined || files.has(v)
    );

    if (!found) {
      const match = importPath.match(/\/([^\/]+)$/);
      const componentName = match
        ? match[1]
        : importPath.replace(/[^a-zA-Z0-9]/g, "");
      placeholderModules[importPath] = createPlaceholderModule(componentName);
    }
  }

  return {
    compiledModules,
    thirdPartyUrls,
    placeholderModules,
    styles: collectedStyles,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function resolveRelativePath(fromDir: string, relativePath: string): string {
  const parts = fromDir.split("/").filter(Boolean);
  const relParts = relativePath.split("/");

  for (const part of relParts) {
    if (part === "..") {
      parts.pop();
    } else if (part !== ".") {
      parts.push(part);
    }
  }

  return "/" + parts.join("/");
}

// Safely embed a string inside an HTML <script> tag.
function safeJsonEmbed(obj: unknown): string {
  return JSON.stringify(obj).replace(/<\//g, "<\\/");
}

// ---------------------------------------------------------------------------
// createPreviewHTML
// ---------------------------------------------------------------------------

export function createPreviewHTML(
  entryPoint: string,
  result: ImportMapResult
): string {
  const { compiledModules, thirdPartyUrls, placeholderModules, styles, errors } =
    result;

  const hasErrors = errors.length > 0;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Preview</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <!-- React 18 UMD globals (React 19 dropped UMD builds).
       Regular scripts run synchronously before any type="module" script,
       so window.React / window.ReactDOM are ready before our shims execute. -->
  <script crossorigin src="https://cdn.jsdelivr.net/npm/react@18.3.1/umd/react.development.js"></script>
  <script crossorigin src="https://cdn.jsdelivr.net/npm/react-dom@18.3.1/umd/react-dom.development.js"></script>
  <style>
    body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    #root { width: 100vw; height: 100vh; }
    .error-boundary { color: red; padding: 1rem; border: 2px solid red; margin: 1rem; border-radius: 4px; background: #fee; }
    .syntax-errors { background: #fef5f5; border: 2px solid #ff6b6b; border-radius: 12px; padding: 32px; margin: 24px; font-family: 'SF Mono', Monaco, Consolas, 'Courier New', monospace; font-size: 14px; box-shadow: 0 4px 6px rgba(0,0,0,.1); }
    .syntax-errors h3 { color: #dc2626; margin: 0 0 20px 0; font-size: 18px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .syntax-errors .error-item { margin: 16px 0; padding: 16px; background: #fff; border-radius: 8px; border-left: 4px solid #ff6b6b; }
    .syntax-errors .error-path { font-weight: 600; color: #991b1b; font-size: 15px; margin-bottom: 8px; }
    .syntax-errors .error-message { color: #7c2d12; margin-top: 8px; white-space: pre-wrap; line-height: 1.5; font-size: 13px; }
    .syntax-errors .error-location { display: inline-block; background: #fee0e0; padding: 2px 6px; border-radius: 4px; font-size: 12px; margin-left: 8px; color: #991b1b; }
  </style>
  ${styles ? `<style>\n${styles}</style>` : ""}

  ${hasErrors ? "" : `
  <!--
    Setup script: runs synchronously (before any module script) and creates
    blob URLs INSIDE this iframe's browsing context.  This avoids the
    "Failed to fetch dynamically imported module" error that occurs when
    blob URLs created in the parent window are imported from a child iframe.
  -->
  <script>
  (function() {
    var _compiled     = ${safeJsonEmbed(compiledModules)};
    var _placeholders = ${safeJsonEmbed(placeholderModules)};
    var _thirdParty   = ${safeJsonEmbed(thirdPartyUrls)};

    // Shim source strings (wrap UMD globals set by the <script> tags above)
    var _shims = {
      react:           ${safeJsonEmbed(REACT_SHIM)},
      reactDom:        ${safeJsonEmbed(REACT_DOM_SHIM)},
      reactDomClient:  ${safeJsonEmbed(REACT_DOM_CLIENT_SHIM)},
      reactJsxRuntime: ${safeJsonEmbed(REACT_JSX_RUNTIME_SHIM)}
    };

    function mkmod(code) {
      return URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    }

    var imports = {};

    // React shims
    imports['react']               = mkmod(_shims.react);
    imports['react-dom']           = mkmod(_shims.reactDom);
    imports['react-dom/client']    = mkmod(_shims.reactDomClient);
    imports['react/jsx-runtime']   = mkmod(_shims.reactJsxRuntime);
    imports['react/jsx-dev-runtime'] = imports['react/jsx-runtime'];

    // Third-party packages (still via CDN)
    for (var pkg in _thirdParty) {
      imports[pkg] = _thirdParty[pkg];
    }

    // Helper: register a module under every alias the import map needs
    function addModule(path, url) {
      imports[path] = url;
      if (path.charAt(0) === '/') {
        imports[path.slice(1)]          = url;  // no leading slash
        imports['@' + path]             = url;  // @/path
        imports['@/' + path.slice(1)]   = url;  // @/path (without slash)
      }
      var noExt = path.replace(/\\.(jsx?|tsx?)$/, '');
      if (noExt !== path) {
        imports[noExt] = url;
        if (path.charAt(0) === '/') {
          imports[noExt.slice(1)]        = url;
          imports['@' + noExt]           = url;
          imports['@/' + noExt.slice(1)] = url;
        }
      }
    }

    // User-compiled modules
    for (var p in _compiled)     { addModule(p, mkmod(_compiled[p])); }
    // Placeholder modules for unresolved local imports
    for (var q in _placeholders) {
      if (!imports[q]) {
        var u = mkmod(_placeholders[q]);
        imports[q] = u;
        if (q.indexOf('@/') === 0) {
          imports[q.replace('@/', '/')] = u;
          imports[q.replace('@/', '')]  = u;
        }
      }
    }

    // Inject import map (must happen before any type="module" script)
    var im = document.createElement('script');
    im.type = 'importmap';
    im.textContent = JSON.stringify({ imports: imports });
    document.head.appendChild(im);

    // Stash entry URL for the module script below
    window.__previewEntryUrl__ = imports[${safeJsonEmbed(entryPoint)}];
  })();
  </script>`}
</head>
<body>
  ${hasErrors ? `
  <div class="syntax-errors">
    <h3>
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" style="flex-shrink:0">
        <path d="M10 0C4.48 0 0 4.48 0 10s4.48 10 10 10 10-4.48 10-10S15.52 0 10 0zm1 15h-2v-2h2v2zm0-4h-2V5h2v6z" fill="#dc2626"/>
      </svg>
      Syntax Error${errors.length > 1 ? "s" : ""} (${errors.length})
    </h3>
    ${errors
      .map((e) => {
        const locationMatch = e.error.match(/\((\d+:\d+)\)/);
        const location = locationMatch ? locationMatch[1] : "";
        const cleanError = e.error.replace(/\(\d+:\d+\)/, "").trim();
        return `
    <div class="error-item">
      <div class="error-path">${e.path}${location ? `<span class="error-location">${location}</span>` : ""}</div>
      <div class="error-message">${cleanError.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>
    </div>`;
      })
      .join("")}
  </div>
  ` : ""}
  <div id="root"></div>
  ${hasErrors ? "" : `
  <script type="module">
    if (!window.React || !window.ReactDOM) {
      document.getElementById('root').innerHTML =
        '<div class="error-boundary"><h2>React failed to load</h2>' +
        '<pre>Could not load React UMD from CDN. Check your internet connection.</pre></div>';
      throw new Error('React UMD not available');
    }
    if (!window.__previewEntryUrl__) {
      document.getElementById('root').innerHTML =
        '<div class="error-boundary"><h2>Entry point not found</h2>' +
        '<pre>No module registered for ${entryPoint}</pre></div>';
      throw new Error('No entry URL');
    }

    const React = window.React;
    const ReactDOM = window.ReactDOM;

    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { hasError: false, error: null };
      }
      static getDerivedStateFromError(error) { return { hasError: true, error }; }
      componentDidCatch(error, info) { console.error('ErrorBoundary:', error, info); }
      render() {
        if (this.state.hasError) {
          return React.createElement('div', { className: 'error-boundary' },
            React.createElement('h2', null, 'Something went wrong'),
            React.createElement('pre', null, this.state.error?.toString())
          );
        }
        return this.props.children;
      }
    }

    async function loadApp() {
      try {
        const mod = await import(window.__previewEntryUrl__);
        const App = mod.default || mod.App;
        if (!App) throw new Error('No default export found in ${entryPoint}');

        const root = ReactDOM.createRoot(document.getElementById('root'));
        root.render(
          React.createElement(ErrorBoundary, null, React.createElement(App))
        );
      } catch (err) {
        console.error('Failed to load app:', err);
        document.getElementById('root').innerHTML =
          '<div class="error-boundary"><h2>Failed to load app</h2><pre>' + err.toString() + '</pre></div>';
      }
    }

    loadApp();
  </script>`}
</body>
</html>`;
}
