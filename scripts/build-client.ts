// Bundle the browser scripts into the built static folder. Run by
// `npm run build` after tsc has copied src/dashboard/static into dist.
//
//   node --import tsx scripts/build-client.ts [outDir]

import { relative } from 'node:path';
import { writeClientBundles } from '../src/dashboard/client-bundle.js';

const outDir = process.argv[2] ?? 'dist/src/dashboard/static';
const written = await writeClientBundles(outDir);
for (const file of written) console.log(`bundled ${relative(process.cwd(), file)}`);
