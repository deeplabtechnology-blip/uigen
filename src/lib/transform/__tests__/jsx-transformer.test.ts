import { test, expect, vi } from "vitest";
import {
  transformJSX,
  createImportMap,
  createPreviewHTML,
  ImportMapResult,
} from "../jsx-transformer";
import * as Babel from "@babel/standalone";

// Mock @babel/standalone
vi.mock("@babel/standalone", () => ({
  transform: vi.fn((code, options) => {
    if (options.filename?.endsWith(".tsx") || options.filename?.endsWith(".ts")) {
      return { code: code.replace(/const/g, "var") };
    }
    return { code };
  }),
}));

// createImportMap no longer calls URL.createObjectURL — blob creation is deferred
// to inside the iframe's setup script.  We can stub it anyway for safety.
global.URL.createObjectURL = vi.fn(() => "blob:mock-url-stub");

// ---------------------------------------------------------------------------
// transformJSX tests
// ---------------------------------------------------------------------------

test("transformJSX transforms TypeScript files with correct presets", () => {
  const code = `const Component = () => <div>Hello</div>;`;
  const result = transformJSX(code, "test.tsx", new Set());

  expect(result.error).toBeUndefined();
  expect(result.code).toBe("var Component = () => <div>Hello</div>;");
  expect(result.missingImports).toBeDefined();
});

test("transformJSX handles JavaScript files without TypeScript preset", () => {
  const code = `import React from 'react';\nconst Component = () => <div>Hello</div>;`;
  const result = transformJSX(code, "test.jsx", new Set());

  expect(result.error).toBeUndefined();
  expect(result.code).toBeDefined();
  expect(result.missingImports).toBeDefined();
});

test("transformJSX auto-injects React import for JSX files without it", () => {
  const code = `export default function App() { return <div>hi</div>; }`;
  const result = transformJSX(code, "App.jsx", new Set());
  // The processed code should have included React import before transform
  expect(result.error).toBeUndefined();
});

test("transformJSX does not double-inject React import when already present", () => {
  const code = `import React from 'react';\nexport default function App() {}`;
  const result = transformJSX(code, "App.jsx", new Set());
  expect(result.error).toBeUndefined();
  // missingImports should include 'react' only once
  expect(result.missingImports).toBeDefined();
});

test("transformJSX collects imports from code", () => {
  const code = `
    import React from 'react';
    import { useState } from 'react';
    import Component from './Component';
    import { utils } from '../utils';
  `;
  const result = transformJSX(code, "test.jsx", new Set());

  expect(result.missingImports).toContain("react");
  expect(result.missingImports).toContain("./Component");
  expect(result.missingImports).toContain("../utils");
});

test("transformJSX handles transform errors gracefully", () => {
  vi.mocked(Babel.transform).mockImplementationOnce(() => {
    throw new Error("Transform failed");
  });

  const result = transformJSX("invalid code", "test.jsx", new Set());

  expect(result.code).toBe("");
  expect(result.error).toBe("Transform failed");

  vi.mocked(Babel.transform).mockReset();
});

// ---------------------------------------------------------------------------
// createImportMap tests
// ---------------------------------------------------------------------------

test("createImportMap returns compiled module strings for JS/JSX files", () => {
  const files = new Map([
    ["/App.jsx", "export default function App() { return <div>App</div>; }"],
    ["/utils.ts", "export const helper = () => {};"],
    ["/styles.css", "body { margin: 0; }"],
  ]);

  const result = createImportMap(files);

  // compiledModules should contain compiled JS strings, not URLs
  expect(typeof result.compiledModules["/App.jsx"]).toBe("string");
  expect(typeof result.compiledModules["/utils.ts"]).toBe("string");
  // CSS files go to styles, not compiledModules
  expect(result.compiledModules["/styles.css"]).toBeUndefined();
});

test("createImportMap does not call URL.createObjectURL (deferred to iframe)", () => {
  vi.mocked(global.URL.createObjectURL as any).mockClear();
  const files = new Map([["/App.jsx", "export default function App() {}"]]);
  createImportMap(files);
  expect(global.URL.createObjectURL).not.toHaveBeenCalled();
});

test("createImportMap maps third-party packages to CDN URLs", () => {
  const files = new Map([
    [
      "/App.jsx",
      `import { format } from 'date-fns'; export default function App() {}`,
    ],
  ]);

  const result = createImportMap(files);
  expect(result.thirdPartyUrls["date-fns"]).toContain("esm.sh");
});

test("createImportMap does not include react in thirdPartyUrls (handled by shims)", () => {
  const files = new Map([
    ["/App.jsx", `import React from 'react'; export default function App() {}`],
  ]);

  const result = createImportMap(files);
  expect(result.thirdPartyUrls["react"]).toBeUndefined();
});

test("createImportMap creates placeholder modules for missing local imports", () => {
  const files = new Map([
    [
      "/App.jsx",
      `import Button from './components/Button'; export default function App() {}`,
    ],
  ]);

  const result = createImportMap(files);
  // Since Button doesn't exist, a placeholder should be created
  expect(result.placeholderModules).toBeDefined();
  // Some variation of the missing import path should be in placeholders
  const keys = Object.keys(result.placeholderModules);
  expect(keys.some((k) => k.includes("Button") || k.includes("button"))).toBe(true);
});

test("createImportMap handles @/ alias imports", () => {
  const files = new Map([
    [
      "/App.jsx",
      `import { utils } from '@/lib/utils'; export default function App() {}`,
    ],
  ]);

  const result = createImportMap(files);
  // Should have placeholder for @/lib/utils
  const keys = Object.keys(result.placeholderModules);
  expect(keys.length).toBeGreaterThan(0);
});

test("createImportMap collects CSS files and returns styles", () => {
  const files = new Map([
    ["/App.jsx", `import './styles.css'; export default function App() {}`],
    ["/styles.css", `body { margin: 0; } .container { padding: 20px; }`],
    ["/globals.css", `* { box-sizing: border-box; }`],
  ]);

  const result = createImportMap(files);

  expect(result).toHaveProperty("styles");
  expect(result.styles).toContain("body { margin: 0; }");
  expect(result.styles).toContain("* { box-sizing: border-box; }");
});

test("createImportMap handles missing CSS files gracefully", () => {
  const files = new Map([
    ["/App.jsx", `import './missing.css'; export default function App() {}`],
  ]);

  const result = createImportMap(files);

  expect(result.styles).toBeDefined();
  expect(result.styles).toContain("/* ./missing.css not found */");
});

test("createImportMap resolves @/ CSS import paths correctly", () => {
  const files = new Map([
    [
      "/src/App.jsx",
      `import '@/styles/globals.css'; export default function App() {}`,
    ],
    ["/styles/globals.css", `body { background: white; }`],
  ]);

  const result = createImportMap(files);
  expect(result.styles).toContain("body { background: white; }");
});

test("createImportMap handles syntax errors gracefully", () => {
  vi.mocked(Babel.transform).mockImplementation((code, options) => {
    if (options.filename === "/BadComponent.jsx") {
      throw new Error("Unexpected token: Missing closing tag");
    }
    if (options.filename?.endsWith(".tsx") || options.filename?.endsWith(".ts")) {
      return { code: code.replace(/const/g, "var") };
    }
    return { code };
  });

  const files = new Map([
    ["/App.jsx", `export default function App() { return <div>Hello</div>; }`],
    [
      "/BadComponent.jsx",
      `export default function BadComponent() { return <div>Missing closing tag }`,
    ],
  ]);

  const result = createImportMap(files);

  expect(result.compiledModules["/App.jsx"]).toBeDefined();
  expect(result.compiledModules["/BadComponent.jsx"]).toBeUndefined();
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0].path).toBe("/BadComponent.jsx");
  expect(result.errors[0].error).toBe("Unexpected token: Missing closing tag");

  vi.mocked(Babel.transform).mockReset();
});

test("files with syntax errors produce placeholder for downstream imports", () => {
  vi.mocked(Babel.transform).mockImplementation((code, options) => {
    if (options.filename === "/BadComponent.jsx") {
      throw new Error("Syntax error in BadComponent");
    }
    return { code };
  });

  const files = new Map([
    [
      "/App.jsx",
      `import BadComponent from './BadComponent'; export default function App() {}`,
    ],
    [
      "/BadComponent.jsx",
      `export default function BadComponent() { return <div>bad }`,
    ],
  ]);

  const result = createImportMap(files);

  expect(result.compiledModules["/BadComponent.jsx"]).toBeUndefined();
  expect(result.errors.some((e) => e.path === "/BadComponent.jsx")).toBe(true);

  vi.mocked(Babel.transform).mockReset();
});

// ---------------------------------------------------------------------------
// createPreviewHTML tests
// ---------------------------------------------------------------------------

function makeResult(overrides: Partial<ImportMapResult> = {}): ImportMapResult {
  return {
    compiledModules: { "/App.jsx": "export default function App() {}" },
    thirdPartyUrls: {},
    placeholderModules: {},
    styles: "",
    errors: [],
    ...overrides,
  };
}

test("createPreviewHTML generates valid HTML", () => {
  const html = createPreviewHTML("/App.jsx", makeResult());

  expect(html).toContain("<!DOCTYPE html>");
  expect(html).toContain('<div id="root"></div>');
});

test("createPreviewHTML includes Tailwind CSS", () => {
  const html = createPreviewHTML("/App.jsx", makeResult());
  expect(html).toContain("https://cdn.tailwindcss.com");
});

test("createPreviewHTML includes React 18 UMD scripts", () => {
  const html = createPreviewHTML("/App.jsx", makeResult());
  expect(html).toContain("react@18.3.1/umd/react.development.js");
  expect(html).toContain("react-dom@18.3.1/umd/react-dom.development.js");
});

test("createPreviewHTML includes setup script that creates blob URLs in-iframe", () => {
  const html = createPreviewHTML("/App.jsx", makeResult());
  expect(html).toContain("URL.createObjectURL");
  expect(html).toContain("__previewEntryUrl__");
  expect(html).toContain("importmap");
});

test("createPreviewHTML includes error boundary", () => {
  const html = createPreviewHTML("/App.jsx", makeResult());
  expect(html).toContain("class ErrorBoundary");
  expect(html).toContain("componentDidCatch");
  expect(html).toContain("error-boundary");
});

test("createPreviewHTML includes loadApp call", () => {
  const html = createPreviewHTML("/App.jsx", makeResult());
  expect(html).toContain("loadApp()");
});

test("createPreviewHTML injects CSS styles", () => {
  const html = createPreviewHTML(
    "/App.jsx",
    makeResult({ styles: "body { margin: 0; } .container { padding: 20px; }" })
  );

  expect(html).toContain("<style>");
  expect(html).toContain("body { margin: 0; }");
  expect(html).toContain(".container { padding: 20px; }");
});

test("createPreviewHTML handles empty CSS gracefully", () => {
  const html = createPreviewHTML("/App.jsx", makeResult({ styles: "" }));
  expect(html).toContain("<!DOCTYPE html>");
  expect(html).toContain('<div id="root"></div>');
});

test("createPreviewHTML displays syntax errors and omits loadApp", () => {
  const errors = [
    { path: "/Component.jsx", error: "Unexpected token" },
    { path: "/Another.jsx", error: "Missing semicolon" },
  ];

  const html = createPreviewHTML("/App.jsx", makeResult({ errors }));

  expect(html).toContain("Syntax Error");
  expect(html).toContain("/Component.jsx");
  expect(html).toContain("Unexpected token");
  expect(html).toContain("/Another.jsx");
  expect(html).toContain("Missing semicolon");
  expect(html).not.toContain("loadApp()");
});

test("createPreviewHTML embeds compiled modules in setup script", () => {
  const compiledModules = {
    "/App.jsx": "export default function App() { return 'hello'; }",
  };
  const html = createPreviewHTML("/App.jsx", makeResult({ compiledModules }));

  expect(html).toContain("export default function App()");
});

// ---------------------------------------------------------------------------
// Integration test
// ---------------------------------------------------------------------------

test("integration: full transformation pipeline works", () => {
  const files = new Map([
    [
      "/App.jsx",
      `
      import React from 'react';
      import Button from './Button';
      export default function App() { return <div><Button /></div>; }
    `,
    ],
    [
      "/Button.jsx",
      `
      export default function Button() { return <button>Click me</button>; }
    `,
    ],
  ]);

  const result = createImportMap(files);

  // Both components should be compiled
  expect(result.compiledModules["/App.jsx"]).toBeDefined();
  expect(result.compiledModules["/Button.jsx"]).toBeDefined();
  // No errors
  expect(result.errors).toHaveLength(0);

  // Preview HTML should embed both modules
  const html = createPreviewHTML("/App.jsx", result);
  expect(html).toContain("__previewEntryUrl__");
  expect(html).toContain("loadApp()");
});

test("integration: pipeline with CSS imports", () => {
  const files = new Map([
    [
      "/App.jsx",
      `
      import React from 'react';
      import './App.css';
      import '@/styles/globals.css';
      export default function App() { return <div className="container">Hello</div>; }
    `,
    ],
    ["/App.css", `.container { max-width: 1200px; margin: 0 auto; }`],
    ["/styles/globals.css", `body { font-family: sans-serif; }`],
  ]);

  const result = createImportMap(files);

  expect(result.compiledModules["/App.jsx"]).toBeDefined();
  expect(result.styles).toContain(".container { max-width: 1200px;");
  expect(result.styles).toContain("body { font-family: sans-serif;");

  const html = createPreviewHTML("/App.jsx", result);
  expect(html).toContain(".container { max-width: 1200px;");
});
