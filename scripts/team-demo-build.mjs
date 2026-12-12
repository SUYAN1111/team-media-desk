import { build } from 'esbuild'
await build({
  stdin: {
    contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {TeamApp} from './client/team.jsx';createRoot(document.querySelector('#app')).render(React.createElement(TeamApp, { localDemo: true }));`,
    resolveDir: process.cwd(),
    loader: 'jsx'
  },
  loader: { '.css': 'text' },
  bundle: true,
  minify: true,
  outfile: 'dist/demo.js',
  define: { 'process.env.NODE_ENV': '"production"' }
})
